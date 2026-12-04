<div align="center">

<a href="https://littleboy9.github.io/InfraLens/"><img src="public/icon-512.png" width="96" height="96" alt="InfraLens logo"></a>

# InfraLens

**See your infrastructure code.** Turn Terraform, OpenTofu, Docker Compose, Dockerfiles, Kubernetes, Helm, Kustomize, AWS CloudFormation and GitHub Actions into interactive architecture diagrams, right in your browser.

[![Open the app](https://img.shields.io/badge/Open%20the%20app-littleboy9.github.io%2FInfraLens-000000?style=for-the-badge)](https://littleboy9.github.io/InfraLens/)

[![Deploy to GitHub Pages](https://github.com/LittleBoy9/InfraLens/actions/workflows/pages.yml/badge.svg)](https://github.com/LittleBoy9/InfraLens/actions/workflows/pages.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-222222)](LICENSE)
[![Privacy: nothing leaves your browser](https://img.shields.io/badge/privacy-nothing%20leaves%20your%20browser-222222)](#privacy)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-222222?logo=typescript&logoColor=white)](tsconfig.app.json)
[![React 19](https://img.shields.io/badge/React-19-222222?logo=react&logoColor=white)](package.json)

[**Live app**](https://littleboy9.github.io/InfraLens/) · [Features](#features) · [Formats](#supported-formats) · [Builder](#builder-design-a-stack-from-scratch) · [FAQ](#faq) · [Run locally](#quick-start)

<a href="https://littleboy9.github.io/InfraLens/"><img src="docs/images/kubernetes.png" alt="InfraLens showing a Kubernetes app as an architecture diagram, with a plain-English explanation and security hints for the selected Deployment" width="100%"></a>

</div>

## What is InfraLens?

InfraLens is a free, open-source **infrastructure-as-code visualizer**. Drop in a Terraform or OpenTofu project, a `docker-compose.yml`, Dockerfiles, Kubernetes manifests, a Helm chart, Kustomize overlays, an AWS CloudFormation / SAM template or your GitHub Actions workflows, and it draws the **architecture diagram**, explains every block in plain English, replays the deploy order step by step (`terraform apply`, `docker compose up`, `kubectl apply`, a pipeline run) and flags security issues.

Everything runs **in your browser**. There is no backend, no account and no tracking: your code is never uploaded.

- **Understand a repo in minutes**: Easy view shows the architecture (resources nested in their VPC, subnet, namespace or network); Detailed view shows every variable, output and reference.
- **Review changes**: compare two versions of a project, or upload a `terraform show -json` plan to see what will be created, changed and destroyed.
- **Catch risky settings early**: offline checks for open admin ports, public buckets and databases, unencrypted storage, privileged containers, committed secrets, wildcard RBAC, script injection in workflows and more.
- **Design from scratch**: a drag-and-drop builder generates a validated `compose.yaml` or a Terraform project for AWS, and load-tests Compose stacks (modelled, or for real with Docker + k6).

## Screenshots

| | |
|:---:|:---:|
| <img src="docs/images/viewer-aws.png" alt="Terraform AWS three-tier project as an architecture diagram with security issues" width="100%"><br>**Terraform on AWS**: VPC, subnets and `count` instances, with the issues list | <img src="docs/images/simulate.png" alt="Simulating docker compose up step by step" width="100%"><br>**Deploy simulation**: `docker compose up`, step by step |
| <img src="docs/images/compare.png" alt="Compare mode showing an added, removed and changed resource" width="100%"><br>**Compare versions**: what a change adds, removes or modifies | <img src="docs/images/github-actions.png" alt="GitHub Actions workflows as a pipeline diagram" width="100%"><br>**GitHub Actions**: workflows, jobs, matrices and `needs` |
| <img src="docs/images/builder-load.png" alt="Docker Compose builder with a simulated load test" width="100%"><br>**Builder + load test**: find the bottleneck before you deploy | <img src="docs/images/builder-aws.png" alt="Terraform for AWS builder with generated .tf files" width="100%"><br>**Terraform (AWS) builder**: secure, validated `.tf` files |

## Supported formats

| Format | Files | What you see |
|---|---|---|
| **Terraform / OpenTofu** | `.tf`, `.tofu`, `.tfvars` | Resources, modules, variables, outputs; `count` / `for_each` expanded into instances when known; evaluated values (`var.instance_type` → `t3.micro`); `tofu apply` / `destroy` order |
| **Terraform / OpenTofu plan** | `tofu show -json plan.out > plan.json` (or `terraform show -json`) | Real values, every `count` / `for_each` instance, the planned action per instance (create / update / replace / delete) with a before → after table, `Plan: X to add, Y to change, Z to destroy`; `tofu apply plan.out` order. `show -json` of a *state* gives a read-only current-state view |
| **Docker Compose** | `compose.yaml`, `docker-compose*.yml` (+ overrides), `.env`, files pulled in with `include:` / `extends.file` | Services, networks, volumes, secrets, published ports, `depends_on` (incl. health conditions), `include:` (nested, conflicts flagged; remote git / OCI / URL includes shown as cards you can provide the file for) and `extends:` (merged, with where each setting came from); `docker compose up` / `down` order |
| **Dockerfile** | `Dockerfile`, `Containerfile`, `*.dockerfile` | Base images → build stages → final image, `COPY --from`, build args, skipped stages; `docker build` order |
| **Kubernetes** | any `.yaml` manifest (multi-document, `kind: List`), Helm charts and Kustomize overlays (rendered in the browser, see below) | Namespaces (as boxes), Deployments / StatefulSets / DaemonSets / Jobs / CronJobs / Pods with images and replicas, Services (matched to pods by label selector), Ingress, ConfigMaps, Secrets (values never shown), volume claims, service accounts and RBAC, autoscalers, network policies, CRDs and custom resources; `kubectl apply` / `delete` order |
| **AWS CloudFormation / SAM** | templates in YAML (short forms `!Ref`, `!GetAtt`, `!Sub` … included) or JSON: `template.yaml`, `*.template`, CDK `*.template.json` | Resources with plain-English descriptions (VPC and subnets as boxes, route-table associations and gateway attachments as edges), parameters (with defaults, `NoEcho` masked), mappings and conditions (Detailed view), outputs and exports; references from `Ref` / `Fn::GetAtt` / `Fn::Sub` / `Fn::FindInMap` / `Fn::If`, dashed `DependsOn`; nested stacks whose template is uploaded open as boxes (parameters in, outputs out); `Fn::ImportValue` links to the uploaded template that exports the name; SAM functions with their implicit API; `aws cloudformation deploy` / `delete-stack` (or `sam deploy`) order |
| **GitHub Actions** | `.github/workflows/*.yml` (or any workflow YAML with `on:` + `jobs:`), `action.yml` | Workflows as boxes with their triggers (push / PR filters, cron in plain English, manual inputs, `workflow_call`, `workflow_run`), jobs with runner, environment, `if:`, timeout and concurrency, `needs:` and `needs.X.outputs.Y` edges, matrices (small ones expanded into one run per combination), service containers, reusable workflows (linked when uploaded) and local composite actions, secrets / vars / inputs / env as pills, every step with its action, version pin and script; replays a pipeline run job by job |

Formats are detected automatically and linked together, e.g. a Compose service with `build: ./api` connects to the stages of `api/Dockerfile`.

Kubernetes notes: kubeconfig files are ignored. **Helm charts** and **Kustomize overlays** are rendered in the browser into plain manifests first (shown in the code view as `<chart>/rendered/templates/*.yaml` and `<overlay>/rendered/kustomize-build.yaml`), so the diagram, simulation and security hints work on the result:

- **Helm** (best effort, like `helm template` with release `release` in namespace `default`): `Chart.yaml`, `values.yaml`, `templates/*.yaml`, `templates/_helpers.tpl` and unpacked subcharts in `charts/` (values by name / alias, `global`, `condition`). Go templates with trim markers, variables, pipelines, `if` / `range` / `with`, `define` / `include` / `tpl`, and the common Sprig functions (`default`, `quote`, `toYaml`, `nindent`, `required`, `merge`, `semverCompare`, `sha256sum` …); `lookup` is always empty. When a chart has several values files (`values-prod.yaml` …) the top bar lets you pick one; it is layered over `values.yaml`. An unknown function or a parse error is reported with its file and line and only that template is skipped. Not rendered: `NOTES.txt`, `templates/tests/`, packaged `.tgz` subcharts and dependencies that were never vendored.
- **Kustomize**: `resources` / `bases` / `components` (nested, cycle-safe), `namespace`, `namePrefix` / `nameSuffix` (references follow: ConfigMap / Secret / PVC / ServiceAccount in pod specs, Ingress backends and TLS, StatefulSet `serviceName`, HPA targets, role bindings), `commonLabels` / `labels` (incl. selectors), `commonAnnotations`, `images`, `replicas`, `configMapGenerator` / `secretGenerator` (literals, env files, files, `behavior`, name hash suffix), `patchesStrategicMerge`, `patches` (strategic merge or JSON 6902, with target selectors) and `patchesJson6902`. Overlays of one base are offered in the top bar (the first one is shown). Remote resources, `helmCharts`, `replacements` and `vars` are not supported.

Everything runs in the browser. Your files are never sent to a server. (The optional [local load-test helper](#real-load-tests-optional-local-helper) runs on your own machine and only when you start it.)

## Features

| | |
|---|---|
| **Upload** | Drag & drop files, a whole folder, a `.zip` of the repo, or paste code. `.terraform/`, `.git/` and `node_modules/` are skipped. |
| **Easy view** | Architecture diagram for everyone. Resources are nested in their VPC, subnet, resource group or namespace. Variables, lookups and "glue" resources (route-table associations, policy attachments, …) are hidden or turned into dotted edges. |
| **Detailed view** | The full graph: variables, locals, outputs, providers, data sources, modules, and every reference, labelled with the attribute that creates it (`vpc_id`, `subnet_ids`, …). |
| **Modules** | Local modules (`source = "./modules/x"`) are expanded into a dashed box with their internals. Module inputs and outputs are wired through. Registry/git modules are shown as a single block. |
| **Simulate** | Animates the real dependency order (`tofu apply`, `docker compose up`, `docker build` and their reverse). Each step handles everything whose dependencies are ready, in parallel. Play, pause, step, change speed, and turn camera-follow on or off. |
| **Plan review** | Upload a plan JSON: each block gets a *create* / *update* / *replace* / *delete* badge (always a word; green / amber / red only reinforce it), the overview shows the CLI summary, and the details panel lists changed attributes before → after. Sensitive values are masked, unknown ones read "(known after apply)", attributes that force a replacement are flagged. The simulation applies only the changes: deletes run in reverse dependency order. |
| **Explain anything** | Click a block for a plain-English description, file & line, apply step, *depends on* / *used by* (with the attribute), blast radius, settings, and syntax-highlighted source. |
| **Code ↔ diagram** | **Open in file** (or click a file in the *Files* tab) shows the whole file in a code panel under the diagram, scrolled to the block with its lines highlighted. Every line that belongs to a block is linked: hover it to highlight the block on the canvas, click it to select the block and move the camera there. Gutter bars mark where each block starts and ends; ↑/↓ (or J/K) move between blocks, Enter selects, Esc closes. Large files stay fast (only visible lines are rendered). |
| **Security hints** | Offline best-practice checks, no rule database or network: internet-open admin/DB ports, public buckets and databases, unencrypted storage, IAM `*` on `*`, hard-coded secrets (Terraform for AWS/Azure/GCP); privileged containers, `docker.sock` mounts, plain-text secrets, unpinned images (Compose); root user, `curl \| sh`, secrets in `ENV`/`ARG` (Dockerfile); privileged pods, host namespaces and `hostPath` mounts, root users, missing memory limits and readiness probes, Secret values committed to the repo, databases on NodePort/LoadBalancer, Ingress without TLS, pods no NetworkPolicy covers, wildcard RBAC and `cluster-admin` bindings (Kubernetes); internet-open admin/DB ports, S3 buckets without a public access block, unencrypted or public RDS, IAM `*` on `*` and AdministratorAccess (CloudFormation); script injection from PR / issue text, `pull_request_target` checking out the PR, third-party actions not pinned to a commit, `write-all` or missing token permissions, secrets printed or written into the file, self-hosted runners on public triggers (GitHub Actions). The overview lists every issue by severity (click one to jump to it, hide low ones); affected blocks get a badge, and the details panel explains why and how to fix it. |
| **Navigate** | Hover to trace neighbours. Selecting highlights the whole upstream and downstream chain. Search, inventory by category, minimap, and Auto / → / ↓ layout. |
| **Compare versions** | **Compare…** adds another version of the project (files, folder or `.zip`, e.g. the branch of a pull request) and shows both in one diagram: `+ added`, `− removed` (ghosted where it used to be) and `~ changed` badges, unchanged blocks dimmed, new and removed connections, an *Only changes* filter, a change list, and a setting-by-setting *before → after* table for each changed block. Secret values stay masked. Things are matched by address, so a rename shows as removed + added. |
| **Export** | Export menu (keyboard accessible): **PNG**, **SVG** (true vector: editable shapes in Inkscape/Illustrator/Figma, typically 15–60 kB), copy PNG to the clipboard, **Mermaid** (`.mmd` or copy; nested subgraphs, ready for GitHub/GitLab Markdown) and **draw.io** (`.drawio`, editable in diagrams.net with the same layout and containers). Files are named `<project>-<easy|detailed>.<ext>`. Dark and light themes. |
| **Fast start** | The landing page loads only itself: the viewer (React Flow + ELK layout) and the builder are separate chunks, fetched when you hover an example, the upload area or a builder button, and JSZip only when a `.zip` is read or written. |
| **Private** | No backend, no analytics, no third-party requests: your files are read locally and even the fonts (Geist, Geist Mono) are served from the app itself. |
| **Share link** | **Share** copies a link that contains the uploaded files, view and root folder, compressed into the URL fragment (`#v1:p=…`). The fragment is never sent to a server, but anyone with the link can read the code. `.env` / `.tfvars` files are left out unless you tick the box. The size is shown, with a warning above ~30 000 characters (some apps cut long links). The builder's **Share** does the same for a design (without its generated passwords); a design opened from a link isn't saved in your browser until you click **Keep**. |

Keyboard: `E` easy view · `D` detailed view · `F` fit · `Space` play/pause simulation · `Esc` close the code panel, then clear.

## Builder: design a stack from scratch

Click **Build from scratch** on the start page:

1. **Drag & drop** components (NGINX proxy, Node/Python/Go APIs, workers, PostgreSQL, MySQL, MongoDB, Redis, MinIO, RabbitMQ, NATS, Prometheus, Grafana) and connect them (drag from a card's right edge to the service it uses).
2. **Generated files** update live: `compose.yaml`, a `.env` with random passwords, an NGINX config that routes to connected apps, and starter Dockerfiles. Copy them, or download everything as a `.zip` and run `docker compose up -d`.
3. **Validate**: instant checks for port clashes, replicas on published ports, dependency cycles, "wait until healthy" without a health check, databases without volumes, unpinned images, exposed databases, inline secrets, and more. Click a problem to jump to the component.
4. **Simulate up** opens the design in the viewer with the animated `docker compose up` order.
5. **Load test** (simulated): choose an entry point, a pattern (constant / ramp / spike / steps), peak req/s and a p95 target. A queueing model (M/M/c per service) estimates throughput, p95 latency, errors and per-service utilisation over time, animated on the canvas. **Find max throughput** computes the highest sustainable rate and the bottleneck, then ramps past it. Recommendations say what to scale or change.

Load-test numbers are estimates from each component's *Performance* settings (requests/second per replica and own latency), not measurements of real containers. Calibrate those numbers with your own app for realistic results, or measure the real thing with the optional local helper (below).

The design is saved in your browser (localStorage) between visits.

### Terraform (AWS) target

Switch the top bar from **Docker Compose** to **Terraform (AWS)** (each target keeps its own design) and start from the **AWS web app starter** (VPC, 2 public + 2 private subnets, internet + NAT gateway, ALB, ECS Fargate service, RDS PostgreSQL, S3, CloudWatch logs) or an empty canvas. The palette has VPC, subnets, internet/NAT gateways, custom security groups, EC2, Auto Scaling groups, ECS clusters and Fargate services, Lambda, Application Load Balancers, RDS (PostgreSQL/MySQL), DynamoDB, ElastiCache Redis, S3, SQS, SNS, CloudFront, Route 53 records, IAM roles, KMS keys, Secrets Manager secrets, CloudWatch log groups and alarms.

Connections mean "uses / sits in" and become real references: subnet placement, security group rules between connected tiers only, target groups and listeners, env vars such as `DB_HOST` / `BUCKET_NAME` / `QUEUE_URL` for Fargate and Lambda, least-privilege IAM statements for S3 / SQS / SNS / DynamoDB / secrets, queue triggers and topic subscriptions. The generated project (`versions.tf` with pinned providers, `variables.tf`, one file per area, `outputs.tf`, `terraform.tfvars.example`) uses secure defaults: encrypted storage, S3 public access blocked, private databases with RDS-managed passwords, `deletion_protection` variable, IMDSv2, `default_tags`, no secrets in code. Validation covers subnet ranges, two-zone requirements, public/private placement, missing NAT or internet gateway, IAM roles, Fargate sizes and more, and the generated code is re-read by the viewer's security checks. **Simulate apply** animates `terraform apply` in the viewer. There is no load test for this target (no honest browser model for AWS throughput).

## Real load tests (optional local helper)

The web app has no backend and stays that way. To measure a design for real, run a small helper program on **your own machine**; the Load tab's **Real (local helper)** mode talks to it on `127.0.0.1` only after you click **Connect**.

```bash
# in a clone of this repo; needs Node 20+ and Docker with Compose v2 (no npm install needed)
node helper/infralens-helper.mjs            # or: npm run helper
node helper/infralens-helper.mjs --origin https://your-infralens.example   # if you use a hosted copy
node helper/infralens-helper.mjs --help
```

It prints a pairing token. Paste it in **Builder → Load → Real (local helper)**, click **Connect** (shows the Docker / Compose status), pick the entry point, pattern, peak and duration, and click **Run real test**. The helper then:

1. writes the generated files (`compose.yaml`, `.env`, NGINX config, Dockerfiles) to a fresh temp directory. Services built from `./<name>` have no source code in the builder, so each gets a tiny placeholder HTTP server (it answers immediately: the numbers show proxy, network and container limits, not your app's own work);
2. checks the project with `docker compose config` and runs `docker compose -p infralens-<id> build` and `up -d --wait`, with published host ports removed (nothing listens on your host or LAN);
3. runs k6 from the `grafana/k6` image on the project network (no k6 install) with a `ramping-arrival-rate` plan that follows the chosen pattern, and samples `docker stats` for CPU / memory per service;
4. streams phases and per-second points (req/s, p50/p95, errors, CPU, memory) back over Server-Sent Events. They are drawn in the same charts as the model (model dashed, measured solid), with a model-vs-measured summary;
5. always tears down: `docker compose down -v`, the built images and the temp directory are removed when the test ends, fails or is cancelled, and on Ctrl+C. One test runs at a time; tests are capped at 10 minutes and 5,000 req/s.

`--dry-run` skips Docker and emits synthetic numbers, to try the UI.

**Security model**

- Listens on `127.0.0.1` only (never `0.0.0.0`); requests whose `Host` is not `localhost` / `127.0.0.1` / `[::1]` with the helper's port are rejected (DNS-rebinding protection).
- Every request needs `Authorization: Bearer <token>`. The token is random, printed once, new on every start, and compared in constant time. The page keeps it in memory only (never in localStorage or sessionStorage) and forgets it on reload.
- CORS is allowed only for exact origins: `http://localhost:5173`, `http://127.0.0.1:5173` and each `--origin`. Other origins get a 403 without CORS headers, so a page on another site cannot read anything. Preflights answer Chrome's Private Network Access.
- Uploaded file paths must be relative, without `..`, absolute paths or odd characters; size caps apply (512 KB per file, 4 MB total). The plan is validated and embedded in the k6 script as JSON only.
- Before anything starts, the resolved compose config is rejected if it uses `privileged`, host network / PID / IPC, added capabilities, devices, bind mounts or build contexts outside the temp directory, custom volume drivers or external resources. This is defence in depth: the files come from the builder, but the helper runs them with your Docker, so only connect pages you trust.
- The browser never contacts the helper unless you click Connect, Run real test or Cancel. Nothing goes anywhere other than your own machine.

## Quick start

**Online**: open **[https://littleboy9.github.io/InfraLens](https://littleboy9.github.io/InfraLens/)**, then drop a folder, a `.zip` of your repository or single files on the page (or open one of the examples).

**Try an example in one click**: [Terraform on AWS](https://littleboy9.github.io/InfraLens/#example=aws) · [Terraform plan](https://littleboy9.github.io/InfraLens/#example=tfplan) · [Docker Compose](https://littleboy9.github.io/InfraLens/#example=docker) · [Kubernetes](https://littleboy9.github.io/InfraLens/#example=kubernetes) · [Helm chart](https://littleboy9.github.io/InfraLens/#example=helm) · [Kustomize](https://littleboy9.github.io/InfraLens/#example=kustomize) · [CloudFormation](https://littleboy9.github.io/InfraLens/#example=cloudformation) · [GitHub Actions](https://littleboy9.github.io/InfraLens/#example=githubActions) · [Compose builder](https://littleboy9.github.io/InfraLens/#builder) · [Terraform (AWS) builder](https://littleboy9.github.io/InfraLens/#builder=aws)

**Guides**: [Terraform diagram generator](https://littleboy9.github.io/InfraLens/terraform-diagram/) · [Terraform plan visualizer](https://littleboy9.github.io/InfraLens/terraform-plan-visualizer/) · [Docker Compose visualizer](https://littleboy9.github.io/InfraLens/docker-compose-visualizer/) · [Kubernetes diagram](https://littleboy9.github.io/InfraLens/kubernetes-diagram/) · [Helm and Kustomize](https://littleboy9.github.io/InfraLens/helm-chart-visualizer/) · [CloudFormation diagram](https://littleboy9.github.io/InfraLens/cloudformation-diagram/) · [GitHub Actions visualizer](https://littleboy9.github.io/InfraLens/github-actions-visualizer/) · [IaC security checks](https://littleboy9.github.io/InfraLens/iac-security-scanner/) · [Terraform generator](https://littleboy9.github.io/InfraLens/terraform-generator/) · [Docker Compose generator](https://littleboy9.github.io/InfraLens/docker-compose-generator/)

**Locally** (Node 20+):

```bash
git clone https://github.com/LittleBoy9/InfraLens.git
cd InfraLens
npm install
npm run dev        # http://localhost:5173
```

```bash
npm test           # unit tests (Vitest)
npm run check      # typecheck + lint + tests + production build
npm run build      # static site in dist/ (host anywhere, no server needed)
npm run helper     # optional local load-test helper (see above)
```

The site deploys to GitHub Pages from `main` (`.github/workflows/pages.yml`); `BASE_PATH=/InfraLens/ npm run build` builds it for a sub-path.

## How it works

```mermaid
flowchart LR
  A["Your files<br/>folder · .zip · paste"] --> B["Detect format"]
  B --> C["Render<br/>Helm · Kustomize"]
  B --> D["Adapters<br/>Terraform · plan JSON · Compose · Dockerfile<br/>Kubernetes · CloudFormation · GitHub Actions"]
  C --> D
  D --> E["One graph<br/>nodes + dependencies"]
  E --> F["Easy / Detailed views"]
  E --> G["Security checks"]
  E --> H["Deploy order<br/>(waves)"]
  F --> I["ELK layout<br/>in a Web Worker"]
  I --> J["Interactive diagram<br/>React Flow"]
```

Every format is read by an adapter into the same graph of nodes and dependencies, so the views, simulation, security checks, compare mode and exports work the same for all of them.

```
src/
├── core/                 pure TypeScript, no React: parsing, graph model, layout
│   ├── parser/hcl.ts     tolerant HCL parser (blocks, attributes, heredocs, ${} templates, error recovery)
│   ├── adapters/         one reader per format → the same graph of nodes + dependencies
│   │   ├── detect.ts     which reader handles each file (by name and content)
│   │   ├── terraform.ts  references, local modules, tfvars
│   │   ├── compose.ts    services, networks, volumes, ports, depends_on, ${VAR} + .env, build: links, include:
│   │   ├── composeMerge.ts  extends: merge rules, path rebasing
│   │   ├── kubernetes.ts manifests: namespaces, workloads, selectors, Ingress, config/secrets, HPA, RBAC, CRDs
│   │   ├── dockerfile.ts stages, base images, COPY --from / RUN --mount, ARGs
│   │   ├── githubActions.ts  workflows, jobs, needs / outputs, matrices, reusable workflows, actions, steps
│   │   └── tfplan.ts     plan / state JSON: instances, planned actions, before → after, masking
│   ├── export/           diagram as code: Mermaid flowchart, draw.io (mxGraph XML)
│   ├── checks/           security / best-practice rules (pure, offline) → findings per node
│   └── model/
│       ├── build.ts      shared node type, merges adapters, computes build steps
│       ├── change.ts     planned actions, labels and the "Plan: …" summary
│       ├── catalog.ts    resource types → category, icon, plain-English description
│       ├── view.ts       Easy (containment, collapsed glue) and Detailed graphs
│       ├── diff.ts       compare two versions: node/setting/edge changes, merged graph
│       └── layout.ts     ELK layered layout; Auto picks the direction that fits best
├── features/
│   ├── landing/          start page (animated hero demo, upload, examples)
│   ├── viewer/           diagram workspace: canvas, sidebar, details panel, simulation bar, diff/ (compare mode)
│   └── builder/          drag-and-drop builder (Compose + Terraform for AWS), generators, validators, load model
├── components/           shared UI (Logo, Icon, CodeView, EdgeMarkers, ScreenLoader)
├── lib/files.ts          reading uploads: files, folders, .zip
├── samples/              example projects (AWS, Azure, GCP, Docker, Kubernetes, Helm, Kustomize, CloudFormation, GitHub Actions, a plan JSON)
├── styles/               design tokens + app-wide styles, self-hosted fonts
└── screens.ts            lazy entry points for the viewer and builder (code-split)
```

An arrow **A → B** means *B uses a value from A*, so A is created first (and destroyed last).

## Privacy

- **No backend.** InfraLens is a static site. Files are read and parsed in your browser and never sent anywhere.
- **No third-party requests.** No analytics, no CDNs, no tracking; even the fonts are self-hosted.
- **Share links keep the code in the URL fragment** (`#…`), which browsers never send to servers. Anyone with the link can read the code, so share it like you would share the code.
- **Remote includes are never downloaded.** A Compose `include:` that points at git, OCI or a URL is shown as a card; you add the file yourself.
- The optional [local load-test helper](#real-load-tests-optional-local-helper) runs on your own machine, only when you start it, and only talks to the page on `127.0.0.1`.

## FAQ

<!-- keep in sync with FAQ in src/lib/seo.ts (the landing page and the site's structured data use it) -->
<details>
<summary><b>What is InfraLens?</b></summary>

InfraLens is a free, open-source tool that turns infrastructure-as-code into an interactive architecture diagram. Drop in Terraform or OpenTofu (HCL or a plan JSON), Docker Compose files, Dockerfiles, Kubernetes manifests, Helm charts, Kustomize overlays, AWS CloudFormation or SAM templates, or GitHub Actions workflows, and it draws the architecture, explains every block in plain English, replays the deploy order step by step and flags security issues. A visual builder generates Docker Compose stacks and Terraform for AWS. It runs entirely in your browser: your code is never uploaded.

</details>

<details>
<summary><b>How do I turn Terraform code into an architecture diagram?</b></summary>

Open InfraLens and drop your Terraform or OpenTofu folder, the .tf files or a .zip of the repository onto the page. It parses the HCL, links resources through their references and draws the diagram: VPCs and subnets become boxes, resources become cards, and arrows show what depends on what. A `terraform show -json` plan works too and adds the planned create, update and delete actions.

</details>

<details>
<summary><b>Can I generate a diagram from a docker-compose.yml file?</b></summary>

Yes. Drop compose.yaml or docker-compose.yml (with its .env, override files, include: and extends) and InfraLens shows services, networks, volumes, published ports and depends_on order, linked to the Dockerfiles that build each image.

</details>

<details>
<summary><b>Can InfraLens visualize Kubernetes manifests, Helm charts and Kustomize?</b></summary>

Yes. Kubernetes manifests are drawn with namespaces as boxes, Services matched to workloads by label selector, Ingress, ConfigMaps, Secrets (values never shown), autoscalers and RBAC. Helm charts and Kustomize overlays are rendered in the browser first, and you can switch the values file or the overlay.

</details>

<details>
<summary><b>Is my infrastructure code uploaded anywhere?</b></summary>

No. InfraLens has no backend. Files are read and parsed in your browser, nothing is sent to a server, and the site makes no third-party requests (even the fonts are self-hosted). Share links keep the code in the URL fragment, which browsers never send to servers.

</details>

<details>
<summary><b>Can InfraLens draw AWS CloudFormation templates and GitHub Actions workflows?</b></summary>

Yes. CloudFormation and SAM templates (YAML with short-form tags like `!Ref` and `!GetAtt`, or JSON) become an AWS architecture diagram with nested stacks and cross-stack imports. GitHub Actions workflows become a pipeline diagram: jobs, `needs`, matrices, reusable workflows and every step, and the simulation replays a run job by job.

</details>

<details>
<summary><b>Can I design infrastructure visually and generate Terraform or docker-compose.yml?</b></summary>

Yes. The builder lets you drag and drop components and connect them. It generates a validated compose.yaml with .env, NGINX config and Dockerfiles, or a Terraform project for AWS (VPC, ALB, ECS Fargate, RDS, S3, Lambda and more) with secure defaults that passes `terraform validate`.

</details>

<details>
<summary><b>Does InfraLens find security issues in Terraform, Docker, Kubernetes or GitHub Actions?</b></summary>

It runs offline best-practice checks: internet-open admin and database ports, public buckets and databases, unencrypted storage, IAM wildcards, hard-coded secrets, privileged containers, docker.sock mounts, root users, unpinned images, committed Kubernetes Secrets, pods without a NetworkPolicy, wildcard RBAC, and in GitHub Actions script injection, `pull_request_target` misuse and actions not pinned to a commit. Only values fixed in the code are checked, so it complements, not replaces, a full scanner.

</details>

<details>
<summary><b>Can I simulate terraform apply or docker compose up?</b></summary>

Yes. The simulation replays the deploy in dependency order, step by step: what is created first, what runs in parallel, and the reverse order for destroy or down.

</details>

<details>
<summary><b>How do I export the diagram?</b></summary>

Use the Export menu: PNG, vector SVG (opens in Inkscape, Figma or Illustrator), Mermaid for GitHub and GitLab Markdown, or a draw.io file you can keep editing.

</details>

<details>
<summary><b>Is InfraLens free and open source?</b></summary>

Yes. InfraLens is free to use and open source under the GNU AGPL-3.0 license. The code is on GitHub at https://github.com/LittleBoy9/InfraLens.

</details>

## Limitations

- Expressions are evaluated best-effort, in the browser, from the uploaded defaults and `.tfvars`: a known `count` / `for_each` becomes one block per instance (more than 50 stay one block), but anything depending on a resource or data source is only known after apply, so `count = length(data.x.ids)` still shows as `×N`. `file()`, `templatefile()`, regex `replace()` and provider functions are not evaluated.
- `.tf.json` files are not parsed yet.
- CloudFormation intrinsic functions are not evaluated: `!If` links both branches, a resource with a `Condition` is always drawn (with a note), `Fn::ForEach` loops are reported and skipped, and SAM's generated resources are only modelled for API events (implicit API) and names like `MyFunctionRole`. Nested stacks and `Fn::ImportValue` only connect to templates that are part of the upload; `Fn::ImportValue` with a computed name is matched by its literal parts (`${AWS::StackName}-VpcId`).
- Helm rendering is a best-effort re-implementation of Go templates and Sprig, not Helm itself: exotic functions are reported, and output can differ from `helm template`. Kustomize remote resources, `helmCharts`, `replacements` and `vars` are not supported. Remote Compose includes (git / OCI / URLs) are never downloaded, since that would send requests to third parties: each one is shown as a "Remote include" card, and you add its file yourself (the card's "Provide the file…" button, or upload a folder named after the repository, e.g. `shared/` or `shared-v1.2.0/`, next to your project).
- GitHub Actions: expressions are not evaluated (`if:` is shown, not decided; a matrix from `fromJSON(…)` is `×N`), so the run replay assumes every job runs. Reusable workflows from other repositories and remote actions are not fetched. A reusable workflow called by exactly one job runs inside that job in the replay; one called from several places keeps its own order.
- Secret-looking values (passwords, tokens) are masked in the details panel, but they are still in the source view.
- Real load tests (local helper) use placeholder servers for services built from `./<name>`, so they measure the proxy, network and containers, not your app code. Images are pulled and built on every run (Docker's cache makes repeats faster).
- Remote modules (registry/git) aren't downloaded, so they appear as one block.
- Security hints only look at values the code itself fixes (literals, locals, module arguments): `cidr_blocks = var.allowed` or `${DB_PASSWORD}` are inputs that can change at deploy time and are never flagged, so a hint-free result is not a guarantee. `.tfvars` and `.env` values are not checked (that is where secrets belong).

## Contributing

Issues and pull requests are welcome.

- Read [`CLAUDE.md`](CLAUDE.md), [`src/core/CLAUDE.md`](src/core/CLAUDE.md) and [`src/features/builder/CLAUDE.md`](src/features/builder/CLAUDE.md): they describe the architecture, the design rules (monochrome UI, no backend, no third-party requests) and how to add a format, a security rule or a builder component.
- Run `npm run check` before opening a pull request, and check the examples on the landing page in the browser (the console must stay clean).
- Keep changes focused: one feature or fix per pull request, with tests.

## License

InfraLens is free software under the [GNU Affero General Public License v3.0](LICENSE). You may use, modify and share it; if you run a modified version as a network service, you must make your source code available to its users.
