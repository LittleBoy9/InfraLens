/**
 * Search-intent landing pages ("terraform diagram generator", "docker compose visualizer" …).
 *
 * Each page is plain, crawler-friendly HTML generated at build time by `seoPlugin`
 * (vite.config.ts) into `<slug>/index.html`, with its own title, description, canonical URL,
 * Open Graph tags, JSON-LD (WebPage + BreadcrumbList + FAQPage), a real screenshot, a code
 * example and a button that opens the example in the app through a clean deep link
 * (`#example=aws`, `#builder=aws`). Keep every claim true to the shipped app.
 */
import { FAQ, FEATURES, FORMATS, SITE } from './seo.ts'

export interface SeoPage {
  slug: string
  /** <title>, ≤ 60 characters */
  title: string
  /** meta description, ≤ 160 characters */
  description: string
  h1: string
  lead: string
  /** docs/images/<image>.png */
  image: string
  imageAlt: string
  /** what the "Open this example" button opens: a deep link (`#example=<id>` or `#builder=<target>`) */
  example: { kind: 'project'; sample: string; name: string; mode: 'easy' | 'detailed' } | { kind: 'design'; target: 'compose' | 'aws' }
  exampleLabel: string
  /** a short excerpt of the example code */
  code: { file: string; lang: string; text: string }
  steps: string[]
  bullets: string[]
  faq: { q: string; a: string }[]
}

export const SEO_PAGES: SeoPage[] = [
  {
    slug: 'terraform-diagram',
    title: 'Terraform diagram generator, free and in your browser',
    description: 'Turn Terraform or OpenTofu code into an interactive architecture diagram: VPCs, subnets, modules and every reference. Free, private, nothing uploaded.',
    h1: 'Terraform diagram generator',
    lead: 'Drop a Terraform or OpenTofu project and get an interactive architecture diagram in seconds: resources grouped by VPC, subnet and resource group, modules expanded, and arrows that show what depends on what. It runs entirely in your browser.',
    image: 'viewer-aws',
    imageAlt: 'A Terraform AWS project drawn as an architecture diagram: VPC with public and private subnets, load balancer, auto scaling group and RDS, with the issues list',
    example: { kind: 'project', sample: 'aws', name: 'AWS three-tier', mode: 'easy' },
    exampleLabel: 'Open the AWS three-tier example',
    code: {
      file: 'network.tf',
      lang: 'hcl',
      text: `resource "aws_vpc" "main" {
  cidr_block           = var.vpc_cidr
  enable_dns_hostnames = true
}

resource "aws_subnet" "public" {
  count                   = 2
  vpc_id                  = aws_vpc.main.id
  cidr_block              = cidrsubnet(var.vpc_cidr, 8, count.index)
  availability_zone       = local.azs[count.index]
  map_public_ip_on_launch = true
}`,
    },
    steps: [
      'Drop your Terraform folder, the .tf files or a .zip of the repository onto InfraLens (tfvars are read too).',
      'InfraLens parses the HCL, evaluates variables, locals, count and for_each, and links every reference.',
      'Explore the Easy view (architecture) or the Detailed view (every variable, output and reference), click any block for a plain-English explanation, and replay terraform apply step by step.',
    ],
    bullets: [
      'AWS, Azure, Google Cloud and any other provider: unknown resource types still get a card and their references.',
      'Local modules are expanded into boxes; count and for_each become real instances when their values are known.',
      'Details for every block: what it is, what it depends on, what depends on it, its settings with evaluated values, and the exact source lines.',
      'Security hints: open admin ports, public buckets and databases, unencrypted storage, IAM wildcards and hard-coded secrets.',
      'Export the diagram as PNG, vector SVG, Mermaid or draw.io.',
    ],
    faq: [
      { q: 'How do I generate a diagram from Terraform code?', a: 'Open InfraLens, drop your Terraform or OpenTofu folder (or a .zip of the repository) onto the page and it draws the architecture diagram immediately. No install, no account, no cloud credentials.' },
      { q: 'Does it need my AWS credentials or a terraform plan?', a: 'No. InfraLens reads the code itself, so no credentials or state are needed. If you want planned changes too, upload the JSON from terraform show -json plan.out.' },
      { q: 'Is it the same as terraform graph?', a: 'terraform graph prints a dependency graph in DOT format. InfraLens draws an architecture diagram you can explore: resources nested in their networks, plain-English explanations, deploy order and security hints.' },
    ],
  },
  {
    slug: 'terraform-plan-visualizer',
    title: 'Terraform plan visualizer: see what will change',
    description: 'Upload terraform show -json output and see every create, update, replace and delete on an architecture diagram, with before and after values. In your browser.',
    h1: 'Terraform plan visualizer',
    lead: 'Review a Terraform or OpenTofu plan as a diagram instead of a wall of text. Every resource gets a create, update, replace or delete badge, changed settings show before and after, and the summary matches terraform plan.',
    image: 'tfplan',
    imageAlt: 'A Terraform plan in InfraLens: create, update, replace and delete badges on the diagram and the summary "Plan: 7 to add, 2 to change, 4 to destroy"',
    example: { kind: 'project', sample: 'tfplan', name: 'Terraform plan', mode: 'easy' },
    exampleLabel: 'Open an example plan',
    code: {
      file: 'shell',
      lang: 'bash',
      text: `terraform plan -out plan.out
terraform show -json plan.out > plan.json
# then drop plan.json on InfraLens`,
    },
    steps: [
      'Create a plan and export it as JSON: terraform plan -out plan.out, then terraform show -json plan.out > plan.json (tofu works the same way).',
      'Drop plan.json on InfraLens. Other JSON files in the upload are ignored.',
      'See the planned actions on the diagram, open a resource for its before and after values, and replay the apply order.',
    ],
    bullets: [
      'Create, update, replace and delete badges with a text label on every changed resource.',
      'A summary like "Plan: 7 to add, 2 to change, 4 to destroy".',
      'Before → after tables; sensitive values are masked and unknown values show as "known after apply".',
      'Every count and for_each instance, with real values from the plan.',
      'State files (terraform show -json) work too, as a read-only view of what exists.',
    ],
    faq: [
      { q: 'How do I visualize a Terraform plan?', a: 'Run terraform show -json plan.out > plan.json and drop plan.json on InfraLens. It draws the resources with their planned actions and shows before and after values.' },
      { q: 'Are secrets in the plan shown?', a: 'No. Values marked sensitive are masked, and the plan file itself is never displayed as source. Everything stays in your browser.' },
    ],
  },
  {
    slug: 'docker-compose-visualizer',
    title: 'Docker Compose visualizer: compose.yaml to diagram',
    description: 'Visualize docker-compose.yml as an interactive diagram: services, networks, volumes, ports and depends_on, linked to the Dockerfiles that build them. Free.',
    h1: 'Docker Compose visualizer',
    lead: 'See a compose.yaml the way it runs: services inside their networks, volumes, published ports and the depends_on order, linked to the Dockerfile stages that build each image. Then replay docker compose up step by step.',
    image: 'simulate',
    imageAlt: 'A Docker Compose project in InfraLens during a docker compose up simulation',
    example: { kind: 'project', sample: 'docker', name: 'Compose web app', mode: 'easy' },
    exampleLabel: 'Open the Compose web app example',
    code: {
      file: 'compose.yaml',
      lang: 'yaml',
      text: `services:
  proxy:
    image: nginx:1.27-alpine
    ports: ["443:443"]
    depends_on: [web, api]
  api:
    build: ./api
    deploy: { replicas: 2 }
    depends_on:
      db: { condition: service_healthy }
  db:
    image: postgres:16
    volumes: [pgdata:/var/lib/postgresql/data]`,
    },
    steps: [
      'Drop compose.yaml (with its .env, override files and Dockerfiles) or the whole repository onto InfraLens.',
      'It reads services, networks, volumes, secrets, ports, include: and extends, and links build: to the Dockerfile stages.',
      'Explore the diagram, open a service for its settings and dependencies, and replay docker compose up and down.',
    ],
    bullets: [
      'depends_on with health conditions, profiles, replicas and published ports.',
      '${VAR} values resolved from .env; secret-looking values are masked.',
      'include: and extends (with extends.file) merged the way Compose merges them.',
      'Dockerfiles drawn as build stages, base images and COPY --from links.',
      'Security hints: privileged containers, docker.sock mounts, root users, unpinned images and plain-text secrets.',
    ],
    faq: [
      { q: 'How do I create a diagram from docker-compose.yml?', a: 'Drop the file (or your project folder) on InfraLens. It draws services, networks, volumes and the start order immediately, with no install and no upload to a server.' },
      { q: 'Can it show the docker compose up order?', a: 'Yes. The simulation replays docker compose up in dependency order, including waits for healthy services, and docker compose down in reverse.' },
    ],
  },
  {
    slug: 'kubernetes-diagram',
    title: 'Kubernetes diagram from YAML manifests, in your browser',
    description: 'Turn Kubernetes YAML into an architecture diagram: namespaces, Deployments, Services by selector, Ingress, ConfigMaps, Secrets and RBAC. Free and private.',
    h1: 'Kubernetes diagram generator',
    lead: 'Upload Kubernetes manifests and see the architecture: workloads inside their namespaces, Services matched to pods by label selector, Ingress routes, config and secrets, autoscalers and RBAC. Secret values are never shown.',
    image: 'kubernetes',
    imageAlt: 'Kubernetes manifests in InfraLens: a shop namespace with Deployments, Services, a StatefulSet, Ingress and security hints for the selected Deployment',
    example: { kind: 'project', sample: 'kubernetes', name: 'Kubernetes shop', mode: 'easy' },
    exampleLabel: 'Open the Kubernetes example',
    code: {
      file: 'k8s/api.yaml',
      lang: 'yaml',
      text: `apiVersion: apps/v1
kind: Deployment
metadata:
  name: api
  namespace: shop
spec:
  replicas: 3
  template:
    metadata:
      labels: { app: api }
    spec:
      containers:
        - name: api
          image: ghcr.io/acme/shop-api:2.4.1`,
    },
    steps: [
      'Drop your manifests (multi-document YAML and kind: List work), a folder or a .zip onto InfraLens.',
      'It links Services to workloads by selector, Ingress to Services, workloads to ConfigMaps, Secrets, PVCs and service accounts.',
      'Explore namespaces as boxes, open any object for a plain-English explanation, and replay kubectl apply in a safe order.',
    ],
    bullets: [
      'Deployments, StatefulSets, DaemonSets, Jobs, CronJobs and Pods with images and replicas.',
      'Services, Ingress with TLS, HorizontalPodAutoscalers, NetworkPolicies, RBAC, CRDs and custom resources.',
      'Helm charts and Kustomize overlays are rendered in the browser first.',
      'Security hints: privileged pods, host namespaces, hostPath mounts, root users, missing memory limits and readiness probes, committed Secrets, pods without a NetworkPolicy and wildcard RBAC.',
    ],
    faq: [
      { q: 'How do I visualize Kubernetes YAML?', a: 'Drop the manifests on InfraLens. Namespaces become boxes, and Services, Ingress, config and secrets are linked to the workloads that use them.' },
      { q: 'Does it connect to my cluster?', a: 'No. InfraLens only reads the YAML you give it, in your browser. It never contacts a cluster or any server.' },
    ],
  },
  {
    slug: 'helm-chart-visualizer',
    title: 'Helm chart and Kustomize visualizer, in your browser',
    description: 'Render a Helm chart or Kustomize overlay in the browser and see the resulting Kubernetes architecture. Switch values files and overlays. Nothing uploaded.',
    h1: 'Helm chart and Kustomize visualizer',
    lead: 'InfraLens renders Helm charts and Kustomize overlays right in your browser, like helm template and kustomize build, and draws the Kubernetes objects they produce. Switch between values files or overlays to see the difference.',
    image: 'helm',
    imageAlt: 'A Helm chart rendered in the browser by InfraLens, with the values file picker and security hints for the resulting Kubernetes objects',
    example: { kind: 'project', sample: 'helm', name: 'Helm chart', mode: 'easy' },
    exampleLabel: 'Open the Helm chart example',
    code: {
      file: 'templates/deployment.yaml',
      lang: 'yaml',
      text: `apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "shop.fullname" . }}
spec:
  replicas: {{ .Values.replicaCount }}
  template:
    spec:
      containers:
        - name: app
          image: "{{ .Values.image.repository }}:{{ .Values.image.tag }}"`,
    },
    steps: [
      'Drop the chart folder (Chart.yaml, values.yaml, templates/) or a repository with kustomization.yaml files.',
      'InfraLens renders the templates or builds the overlay in the browser, then reads the resulting manifests.',
      'Pick another values file or overlay in the top bar and the diagram updates.',
    ],
    bullets: [
      'Helm: Go templates with trim markers, variables, pipelines, if/range/with, define/include/tpl and the common Sprig functions; unpacked subcharts.',
      'Kustomize: resources, bases, components, namespace, name prefix/suffix with reference updates, labels, images, replicas, generators and every patch form.',
      'Errors are reported with file and line; only the failing template is skipped.',
      'Everything else works on the result: diagram, simulation, security hints and export.',
    ],
    faq: [
      { q: 'Can I see what a Helm chart deploys without a cluster?', a: 'Yes. Drop the chart on InfraLens: it renders the templates in your browser and draws the Kubernetes objects, with no cluster and no helm binary needed.' },
      { q: 'Is it exactly the same as helm template?', a: 'It is a best-effort re-implementation of Go templates and Sprig. Most charts render the same; unsupported functions are reported instead of failing silently.' },
    ],
  },
  {
    slug: 'cloudformation-diagram',
    title: 'CloudFormation diagram generator: template to architecture',
    description: 'Visualize AWS CloudFormation and SAM templates (YAML or JSON) as an architecture diagram with nested stacks, imports and plain-English explanations. Free.',
    h1: 'CloudFormation diagram generator',
    lead: 'Drop a CloudFormation or SAM template and see the AWS architecture: VPCs and subnets as boxes, every Ref, GetAtt and Sub reference as an arrow, nested stacks expanded and cross-stack imports linked.',
    image: 'cloudformation',
    imageAlt: 'An AWS CloudFormation template drawn as an architecture diagram in InfraLens',
    example: { kind: 'project', sample: 'cloudformation', name: 'CloudFormation web stack', mode: 'easy' },
    exampleLabel: 'Open the CloudFormation example',
    code: {
      file: 'template.yaml',
      lang: 'yaml',
      text: `AWSTemplateFormatVersion: "2010-09-09"
Resources:
  Vpc:
    Type: AWS::EC2::VPC
    Properties:
      CidrBlock: 10.0.0.0/16
  PublicSubnetA:
    Type: AWS::EC2::Subnet
    Properties:
      VpcId: !Ref Vpc
      CidrBlock: !Select [0, !Cidr [!GetAtt Vpc.CidrBlock, 4, 8]]`,
    },
    steps: [
      'Drop template.yaml, *.template or a CDK *.template.json (several templates at once work too).',
      'InfraLens reads every short-form tag (!Ref, !GetAtt, !Sub …) and links resources, parameters, mappings, conditions and outputs.',
      'Explore the diagram, open a resource for a plain-English explanation, and replay aws cloudformation deploy step by step.',
    ],
    bullets: [
      'YAML and JSON templates, including SAM (serverless functions with their implicit API).',
      'Nested stacks expand into boxes when their template is uploaded; Fn::ImportValue links to the exporting template.',
      'DependsOn shown as dashed edges; resources with a Condition get a note.',
      'Security hints: open admin ports, S3 without a public access block, unencrypted or public RDS, IAM wildcards.',
    ],
    faq: [
      { q: 'How do I visualize a CloudFormation template?', a: 'Drop the template on InfraLens. It draws the AWS resources with their references, groups subnets inside their VPC and expands nested stacks you upload.' },
      { q: 'Does it support SAM and CDK?', a: 'Yes. SAM templates work directly, and CDK apps work through the synthesized *.template.json files in cdk.out.' },
    ],
  },
  {
    slug: 'github-actions-visualizer',
    title: 'GitHub Actions visualizer: workflows as a pipeline diagram',
    description: 'See GitHub Actions workflows as a pipeline diagram: jobs, needs, matrices, reusable workflows and steps, plus checks for script injection and unpinned actions.',
    h1: 'GitHub Actions workflow visualizer',
    lead: 'Turn .github/workflows into a pipeline diagram: triggers, jobs and the needs between them, matrix runs, reusable workflows and composite actions. Replay a run job by job and catch risky workflow patterns.',
    image: 'github-actions',
    imageAlt: 'GitHub Actions workflows drawn as a pipeline diagram in InfraLens, with CI, Release and Deploy workflows and their jobs',
    example: { kind: 'project', sample: 'githubActions', name: 'GitHub Actions', mode: 'easy' },
    exampleLabel: 'Open the GitHub Actions example',
    code: {
      file: '.github/workflows/ci.yml',
      lang: 'yaml',
      text: `on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    strategy:
      matrix: { node: [20, 22, 24] }
    steps:
      - uses: actions/checkout@v4
      - run: npm test
  build:
    needs: test
    runs-on: ubuntu-latest`,
    },
    steps: [
      'Drop your repository, the .github folder or individual workflow files onto InfraLens.',
      'It reads triggers, jobs, needs, outputs, matrices, services, reusable workflows and local actions.',
      'Explore the pipeline, open a job to see every step with its action and script, and replay a run.',
    ],
    bullets: [
      'Triggers in plain English, including cron schedules and manual inputs.',
      'Matrices expanded into one run per combination; reusable workflows and local actions linked.',
      'Secrets, vars, inputs and env shown as references, never their values.',
      'Security checks: script injection from PR and issue text, pull_request_target misuse, actions not pinned to a commit, write-all permissions, self-hosted runners on public triggers.',
    ],
    faq: [
      { q: 'How do I visualize GitHub Actions workflows?', a: 'Drop your .github/workflows files (or the whole repository) on InfraLens. It draws each workflow as a box with its jobs and the needs between them.' },
      { q: 'Can it find security problems in workflows?', a: 'Yes, offline checks flag script injection from untrusted event fields, pull_request_target with a PR checkout, unpinned third-party actions, broad token permissions and secrets printed in scripts.' },
    ],
  },
  {
    slug: 'iac-security-scanner',
    title: 'Free IaC security checks for Terraform, Docker and Kubernetes',
    description: 'Find risky settings in Terraform, CloudFormation, Docker Compose, Dockerfiles, Kubernetes and GitHub Actions, shown on an architecture diagram. Free, offline.',
    h1: 'Infrastructure-as-code security checks',
    lead: 'InfraLens runs offline best-practice checks on your infrastructure code and shows each finding on the diagram, so you see not just what is wrong but where it sits in the architecture and what it affects.',
    image: 'viewer-aws',
    imageAlt: 'InfraLens showing security findings for a Terraform AWS project: unencrypted storage, missing deletion protection and a bucket without a public access block',
    example: { kind: 'project', sample: 'aws', name: 'AWS three-tier', mode: 'easy' },
    exampleLabel: 'See the findings on the AWS example',
    code: {
      file: 'security.tf',
      lang: 'hcl',
      text: `resource "aws_security_group_rule" "ssh" {
  type        = "ingress"
  from_port   = 22
  to_port     = 22
  protocol    = "tcp"
  cidr_blocks = ["0.0.0.0/0"]   # flagged: SSH open to the internet
}`,
    },
    steps: [
      'Drop your infrastructure code onto InfraLens.',
      'Findings appear in the overview by severity, and affected blocks get a badge on the diagram.',
      'Open a finding for why it matters and a concrete fix.',
    ],
    bullets: [
      'Terraform (AWS, Azure, GCP): internet-open admin and database ports, public buckets and databases, unencrypted storage, IAM * on *, hard-coded secrets.',
      'Docker Compose and Dockerfiles: privileged containers, docker.sock mounts, root users, curl | sh, unpinned images, plain-text secrets.',
      'Kubernetes: privileged pods, host namespaces, hostPath, root users, missing limits and readiness probes, committed Secrets, missing NetworkPolicies, wildcard RBAC.',
      'CloudFormation and GitHub Actions rules too. Only values fixed in the code are checked, so variables are never guessed.',
    ],
    faq: [
      { q: 'Is it a replacement for tfsec, Checkov or Trivy?', a: 'No. It is a quick, visual first pass that runs in your browser. Use a full scanner in CI; use InfraLens to understand findings in the context of the architecture.' },
      { q: 'Is my code sent anywhere for scanning?', a: 'No. All checks run in your browser. There is no backend and no rule download.' },
    ],
  },
  {
    slug: 'terraform-generator',
    title: 'Visual Terraform generator for AWS, with secure defaults',
    description: 'Design AWS infrastructure by drag and drop (VPC, ALB, ECS Fargate, RDS, S3, Lambda) and get a validated Terraform project with secure defaults. Free.',
    h1: 'Visual Terraform generator for AWS',
    lead: 'Drag AWS components onto a canvas, connect them, and InfraLens writes an idiomatic Terraform project: pinned providers, variables, one file per area, outputs and secure defaults. The generated starter passes terraform validate.',
    image: 'builder-aws',
    imageAlt: 'The InfraLens builder with the AWS web app starter and the generated Terraform files',
    example: { kind: 'design', target: 'aws' },
    exampleLabel: 'Open the AWS web app starter',
    code: {
      file: 'versions.tf',
      lang: 'hcl',
      text: `terraform {
  required_version = ">= 1.6"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}`,
    },
    steps: [
      'Open the builder and switch the target to Terraform (AWS), or start from the AWS web app starter.',
      'Add VPCs, subnets, load balancers, ECS Fargate services, Lambda, RDS, DynamoDB, S3, SQS, SNS, CloudFront and more, and connect them.',
      'Download the generated project or open it in the viewer to see the terraform apply order.',
    ],
    bullets: [
      'Connections become real references: subnet placement, security group rules between tiers, target groups, env vars and least-privilege IAM.',
      'Secure defaults: encrypted storage, S3 public access blocked, private databases with managed passwords, IMDSv2, default tags, no secrets in code.',
      'Validation with fix suggestions: two availability zones, NAT and internet gateways, public and private placement, IAM roles.',
    ],
    faq: [
      { q: 'Does the generated Terraform actually work?', a: 'The AWS web app starter and a design using every component pass terraform init and terraform validate, and are formatted with terraform fmt.' },
      { q: 'Do I need an AWS account to use the builder?', a: 'No. The builder only writes files in your browser. You apply them yourself with Terraform when you are ready.' },
    ],
  },
  {
    slug: 'docker-compose-generator',
    title: 'Docker Compose generator with a load test, in your browser',
    description: 'Build a Docker Compose stack by drag and drop: get compose.yaml, .env, an NGINX config and Dockerfiles, then load-test it to find the bottleneck. Free.',
    h1: 'Docker Compose generator',
    lead: 'Drag components onto a canvas (NGINX, Node, Python or Go APIs, workers, PostgreSQL, MySQL, MongoDB, Redis, RabbitMQ, Prometheus, Grafana) and InfraLens generates a validated compose.yaml, a .env with random passwords, an NGINX config and starter Dockerfiles.',
    image: 'builder-load',
    imageAlt: 'The InfraLens Docker Compose builder running a load test that finds the api service as the bottleneck',
    example: { kind: 'design', target: 'compose' },
    exampleLabel: 'Open the web app starter',
    code: {
      file: 'compose.yaml',
      lang: 'yaml',
      text: `services:
  proxy:
    image: nginx:1.27-alpine
    ports: ["80:80"]
    depends_on: [web, api]
  api:
    build: ./api
    environment:
      DATABASE_URL: postgres://app:\${DB_PASSWORD}@db:5432/app`,
    },
    steps: [
      'Open the builder and start from the web app starter or an empty canvas.',
      'Add and connect services; connections become depends_on, connection strings and NGINX routes.',
      'Download the files, or run a load test: a queueing model estimates throughput and finds the bottleneck, or measure for real with Docker and k6.',
    ],
    bullets: [
      'Live validation: port clashes, cycles, health checks, databases without volumes, unpinned images, exposed databases.',
      'Simulated load test with ramp, spike and step patterns, p95 latency and per-service utilisation.',
      'Optional real load test through a local helper that runs the stack with Docker and k6 on your own machine.',
    ],
    faq: [
      { q: 'How do I generate a docker-compose.yml visually?', a: 'Open the InfraLens builder, drag in the services you need and connect them. compose.yaml, .env, the NGINX config and Dockerfiles are generated as you go.' },
      { q: 'Are the load-test numbers real?', a: 'The built-in test is a queueing model, labelled as an estimate. For measured numbers, run the optional local helper, which starts the stack with Docker and load-tests it with k6.' },
    ],
  },
]

// ------------------------------------------------------------------ rendering

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
export const pageUrl = (p: SeoPage) => new URL(`${p.slug}/`, SITE.url).href
const imageUrl = (name: string) => new URL(`images/${name}.png`, SITE.url).href

export function pageJsonLd(p: SeoPage): object[] {
  return [
    {
      '@context': 'https://schema.org',
      '@type': 'WebPage',
      name: p.title,
      url: pageUrl(p),
      description: p.description,
      primaryImageOfPage: imageUrl(p.image),
      isPartOf: { '@type': 'WebSite', name: SITE.name, url: SITE.url },
      about: { '@type': 'SoftwareApplication', name: SITE.name, url: SITE.url, applicationCategory: 'DeveloperApplication', operatingSystem: 'Any (runs in a web browser)', offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' } },
    },
    {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: SITE.name, item: SITE.url },
        { '@type': 'ListItem', position: 2, name: p.h1, item: pageUrl(p) },
      ],
    },
    {
      '@context': 'https://schema.org',
      '@type': 'FAQPage',
      mainEntity: p.faq.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })),
    },
  ]
}

const MARK = `<svg width="22" height="22" viewBox="0 0 32 32" aria-hidden="true"><rect x="1" y="1" width="30" height="30" rx="8" fill="currentColor"/><path d="M10 11 L16 21 L22 11" fill="none" stroke="var(--bg)" stroke-width="1.8" stroke-linecap="round" opacity="0.55"/><circle cx="10" cy="11" r="3" fill="var(--bg)"/><circle cx="22" cy="11" r="3" fill="var(--bg)"/><circle cx="16" cy="21.5" r="3.4" fill="var(--bg)"/></svg>`

const CSS = `:root{--bg:#000;--panel:#0d0d0d;--border:#262626;--text:#ededed;--text-2:#a1a1a1;--text-3:#8b8b8b;color-scheme:dark}
@media (prefers-color-scheme:light){:root{--bg:#fff;--panel:#f6f6f6;--border:#e5e5e5;--text:#0a0a0a;--text-2:#525252;--text-3:#707070;color-scheme:light}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.65 Geist,system-ui,-apple-system,Segoe UI,sans-serif}
a{color:inherit}main,header,footer{max-width:960px;margin:0 auto;padding:0 20px}
header{display:flex;align-items:center;gap:16px;height:64px;border-bottom:1px solid var(--border)}
.brand{display:flex;align-items:center;gap:9px;font-weight:650;text-decoration:none}
header nav{margin-left:auto;display:flex;gap:16px;font-size:14px;color:var(--text-2)}header nav a{text-decoration:none}
.crumbs{font-size:13px;color:var(--text-3);margin:28px 0 0}.crumbs a{text-decoration:none}
h1{font-size:clamp(30px,5vw,46px);line-height:1.1;letter-spacing:-.02em;margin:10px 0 16px}
.lead{font-size:18px;color:var(--text-2);max-width:68ch;margin:0}
.ctas{display:flex;flex-wrap:wrap;gap:10px;margin:26px 0 8px}
.btn{display:inline-flex;align-items:center;height:42px;padding:0 18px;border-radius:9px;border:1px solid var(--border);text-decoration:none;font-weight:550;font-size:15px}
.btn.primary{background:var(--text);color:var(--bg);border-color:var(--text)}
.note{font-size:13px;color:var(--text-3);margin:6px 0 0}
figure{margin:34px 0;border:1px solid var(--border);border-radius:12px;overflow:hidden;background:var(--panel)}
figure img{display:block;width:100%;height:auto}figcaption{font-size:13px;color:var(--text-3);padding:10px 14px;border-top:1px solid var(--border)}
h2{font-size:24px;letter-spacing:-.01em;margin:44px 0 12px}
ol,ul{padding-left:22px}li{margin:6px 0}
pre{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:16px;overflow:auto;font:13.5px/1.6 'Geist Mono',ui-monospace,SFMono-Regular,Menlo,monospace}
.file{font-size:12.5px;color:var(--text-3);margin:0 0 6px;font-family:'Geist Mono',ui-monospace,monospace}
details{border-bottom:1px solid var(--border);padding:12px 0}summary{cursor:pointer;font-weight:600}details p{color:var(--text-2);margin:8px 0 0}
.related{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:10px;padding:0;list-style:none}
.related a{display:block;padding:12px 14px;border:1px solid var(--border);border-radius:10px;text-decoration:none;font-size:14.5px}
footer{margin-top:64px;padding:28px 20px 40px;border-top:1px solid var(--border);font-size:13.5px;color:var(--text-3)}
footer nav{display:flex;flex-wrap:wrap;gap:6px 16px;margin-top:8px}
:focus-visible{outline:2px solid var(--text);outline-offset:2px;border-radius:4px}`

/** the clean deep link that opens a page's example in the app (`#example=…` / `#builder=…`) */
export const exampleHref = (p: SeoPage) => `${SITE.url}#${p.example.kind === 'project' ? `example=${p.example.sample}` : `builder=${p.example.target}`}`

/** full HTML for one page */
export function pageHtml(p: SeoPage): string {
  const href = exampleHref(p)
  const others = SEO_PAGES.filter((o) => o.slug !== p.slug)
  const home = SITE.url
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${esc(p.title)}</title>
<meta name="description" content="${esc(p.description)}" />
<meta name="robots" content="index, follow, max-image-preview:large" />
<link rel="canonical" href="${pageUrl(p)}" />
<link rel="icon" type="image/svg+xml" href="../favicon.svg" />
<link rel="apple-touch-icon" href="../apple-touch-icon.png" />
<meta name="color-scheme" content="dark light" />
<meta property="og:type" content="website" />
<meta property="og:site_name" content="${SITE.name}" />
<meta property="og:title" content="${esc(p.title)}" />
<meta property="og:description" content="${esc(p.description)}" />
<meta property="og:url" content="${pageUrl(p)}" />
<meta property="og:image" content="${imageUrl(p.image)}" />
<meta property="og:image:alt" content="${esc(p.imageAlt)}" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="${esc(p.title)}" />
<meta name="twitter:description" content="${esc(p.description)}" />
<meta name="twitter:image" content="${imageUrl(p.image)}" />
${pageJsonLd(p).map((o) => `<script type="application/ld+json">${JSON.stringify(o).replace(/</g, '\\u003c')}</script>`).join('\n')}
<style>${CSS}</style>
</head>
<body>
<header>
  <a class="brand" href="${home}">${MARK}<span>${SITE.name}</span></a>
  <nav aria-label="Site"><a href="${home}">Open the app</a><a href="${SITE.repo}">GitHub</a></nav>
</header>
<main>
  <p class="crumbs"><a href="${home}">${SITE.name}</a> / ${esc(p.h1)}</p>
  <h1>${esc(p.h1)}</h1>
  <p class="lead">${esc(p.lead)}</p>
  <div class="ctas">
    <a class="btn primary" href="${esc(href)}">${esc(p.exampleLabel)}</a>
    <a class="btn" href="${home}">Open InfraLens with your own code</a>
  </div>
  <p class="note">Free and open source. Runs in your browser: your code is never uploaded.</p>
  <figure>
    <img src="../images/${p.image}.png" width="1440" height="900" alt="${esc(p.imageAlt)}" loading="eager" fetchpriority="high" decoding="async" />
    <figcaption>${esc(p.imageAlt)}</figcaption>
  </figure>
  <h2>How it works</h2>
  <ol>${p.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>
  <h2>What you get</h2>
  <ul>${p.bullets.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>
  <h2>Example</h2>
  <p class="file">${esc(p.code.file)}</p>
  <pre><code class="language-${p.code.lang}">${esc(p.code.text)}</code></pre>
  <h2>Questions</h2>
  ${p.faq.map((f) => `<details><summary>${esc(f.q)}</summary><p>${esc(f.a)}</p></details>`).join('\n  ')}
  <h2>More from ${SITE.name}</h2>
  <ul class="related">${others.map((o) => `<li><a href="../${o.slug}/">${esc(o.h1)}</a></li>`).join('')}</ul>
</main>
<footer>
  <div>${SITE.name} is free software under the GNU AGPL-3.0. No backend, no tracking: everything runs in your browser.</div>
  <nav aria-label="Footer"><a href="${home}">Home</a>${SEO_PAGES.map((o) => `<a href="../${o.slug}/">${esc(o.h1)}</a>`).join('')}<a href="${SITE.repo}">Source on GitHub</a></nav>
</footer>
</body>
</html>
`
}

/** a static 404 for GitHub Pages: points back home, not indexed */
export function notFoundHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Page not found · ${SITE.name}</title>
<meta name="robots" content="noindex" />
<meta name="color-scheme" content="dark light" />
<style>${CSS} main{padding-top:80px}</style>
</head>
<body>
<main>
  <h1>Page not found</h1>
  <p class="lead">This page doesn't exist. ${SITE.name} turns infrastructure code into interactive architecture diagrams, in your browser.</p>
  <div class="ctas"><a class="btn primary" href="${SITE.url}">Open ${SITE.name}</a></div>
  <h2>Guides</h2>
  <ul class="related">${SEO_PAGES.map((o) => `<li><a href="${pageUrl(o)}">${esc(o.h1)}</a></li>`).join('')}</ul>
</main>
</body>
</html>
`
}

const plainText = (s: string) => s.replace(/`([^`]+)`/g, '$1')

/** https://llmstxt.org "full" variant: everything an answer engine needs, in one Markdown file */
export function llmsFullTxt(): string {
  return `# ${SITE.name}

> ${SITE.summary}

- Website: ${SITE.url}
- Source code: ${SITE.repo}
- License: GNU ${SITE.license} (free and open source)
- Privacy: no backend, no account, no analytics, no third-party requests; code never leaves the browser
- Deep links: ${SITE.url}#example=<id> opens an example (aws, azure, gcp, docker, kubernetes, helm, kustomize, cloudformation, githubActions, tfplan); ${SITE.url}#builder=aws opens the Terraform (AWS) builder

## Supported formats

${FORMATS.map((f) => `- ${f.name}: ${plainText(f.files)}`).join('\n')}

## Features

${FEATURES.map((f) => `- ${f.title}: ${plainText(f.text)}`).join('\n')}

${SEO_PAGES.map(
  (p) => `## ${p.h1}

URL: ${pageUrl(p)}

${p.lead}

How it works:
${p.steps.map((x, i) => `${i + 1}. ${x}`).join('\n')}

What you get:
${p.bullets.map((b) => `- ${b}`).join('\n')}

${p.faq.map((f) => `### ${f.q}\n\n${f.a}`).join('\n\n')}`,
).join('\n\n')}

## FAQ

${FAQ.map((f) => `### ${f.q}\n\n${plainText(f.a)}`).join('\n\n')}
`
}
