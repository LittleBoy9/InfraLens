# src/features/builder — drag-and-drop builder (Docker Compose | Terraform for AWS)

## Files

| File | Role |
|---|---|
| `targets.ts` | **target abstraction**: `TARGETS.compose` / `TARGETS.aws` (palette + groups, `newService`, `generate`, `validate`, `starter`, `prepare`, storage key, wording, `loadTest`), `targetOf(design)`, `migrateStored` |
| `aws/templates.ts` | AWS palette: `AwsTemplate` (`kind`, `group`, inspector `fields`, `defaults`, `connects` sentence) |
| `aws/model.ts` | `Graph` (out/in/subnets/vpcOf/hasSg/role/kmsOf), `prop/str/num/flag`, `tfName`, **`linkEffect(a, b)`** (what a connection becomes, or null), `envPlan`, `metricOf`, card summary, `newAwsService`, `awsStarterDesign` |
| `aws/generate.ts` | `generateAws(design)` → versions.tf, variables.tf, network/security/compute/loadbalancer/storage/messaging/edge/monitoring.tf (only non-empty ones), outputs.tf, terraform.tfvars.example, .gitignore, Lambda starter sources; `owners` (address → component id) |
| `aws/hcl.ts` | tiny HCL writer (`block`, `obj`, `list`, `call`, `q`): `terraform fmt` alignment, `${`/`%{` escaped in strings |
| `aws/validate.ts` | `validateAws` (network, placement, IAM, ports, wrong-way / meaningless links) + read-back through `buildProject` + `runChecks` (high/medium findings → warnings on the owning component) |
| `aws/AwsPanels.tsx` | `AwsInspector` (component fields from the template, env, connection effects; link; project) |
| `templates.ts` | palette components: image, ports, env, secrets, volume, healthcheck, role, `perf` defaults, `connect` (env var a caller gets), starter Dockerfiles |
| `design.ts` | `Design { name, services, links, secrets }`, `newService`, `linkEnv`, `nginxConf`, **`generate()`** → files, `ensureSecrets`, `starterDesign()` |
| `validate.ts` | `validate(design, generated)` → `Issue[]` (error / warning / info, with `fix` text and `serviceId`/`linkId`) |
| `loadModel.ts` | simulated load test: `runLoadTest`, `findCapacity`, `steadyState`, `rateAt` |
| `Builder.tsx` | screen: palette, memoised `Canvas`, right panel tabs (Edit / Files / Problems / Load), undo |
| `builderNodes.tsx` | service card + connection edge (components only) |
| `context.ts` | `BuilderContext` (issues, live load, proxy ids, delete callbacks), `SvcNode` / `LinkEdge` types |
| `panels.tsx` | Inspector (service / link / project), FilesPanel, ProblemsPanel |
| `download.ts` | `downloadZip` (JSZip) |
| `shareDesign.ts` | `designForShare` (drops secrets) / `designFromShare` (validates untrusted JSON) for `#v1:b=` links |
| `LoadPanel.tsx`, `charts.tsx` | load-test UI; SVG `LineChart` + `UtilBars` (`utilStatus` / `STATUS_LABEL` live in `loadModel.ts`) |
| `helperClient.ts` | real tests via the local helper: fetch calls to `127.0.0.1`, SSE parsing (`parseSse` / `toHelperEvent`), `planStages` (pattern → k6 stages), `buildRunRequest`, `summarizeMeasured`, friendly error text |
| `realLoad.ts` | module-level store + `useRealLoad()` (mode, port, in-memory token, connection, current run), `realActions` |
| `RealLoadPanel.tsx` | Real mode UI: `RealConnect`, `RealRunControls`, `RealResults` |

`.tsx` files export components only (oxlint `only-export-components`); shared
values go in a `.ts` file.

Each target keeps its own design: Compose in `localStorage['infralens-builder-v1']`
(unchanged key), Terraform in `'infralens-builder-aws-v1'`, the last target in
`'infralens-builder-target'` (debounced 400 ms; the top-bar switch saves the current
design at once and loads the other). `Design.target` is `undefined` for Compose — designs
and `#v1:b=` links made before targets have none, so keep it optional and never write
`'compose'`. `migrateStored` drops components that don't belong to the target.
A design opened from a share link (`fromLink` prop) is *not* persisted: edits go
to App via `onLinkEdit` (so Simulate up → back keeps them) until the user clicks
**Keep**, which clears the hash and starts saving (replacing the stored design).
The target switch is disabled while a link design is unkept.

## Terraform (AWS) target

- Components share the Compose `Service` shape (canvas, undo, share links reuse it);
  their settings live in `Service.props` (keys from the template `fields`), the
  Compose-only fields stay inert. `env` is used by Fargate / Lambda. Links keep
  `waitHealthy: false, calls: 1` (unused).
- A link `a → b` means *a uses / sits in b* (api → db, api → private subnet,
  subnet → VPC, private subnet → NAT, NAT → public subnet, ALB → app, queue → Lambda
  = trigger, topic → queue/Lambda = subscription, alarm → watched resource / SNS).
  `linkEffect` is the single source of what a pair means (inspector text and the
  "does nothing / points the wrong way" checks); generate implements the same pairs.
- Generated security: one SG per ALB/app/database; ingress rules only per connection
  (`referenced_security_group_id`), ALB egress only to its targets, the only world-open
  ingress is 80/443 on ALBs. IAM: per role, a `aws_iam_policy_document` of statements
  from what its users connect to (no `*`), plus KMS decrypt for data encrypted with a
  customer key. Fargate gets DB passwords / secrets via `secrets` (execution role);
  Lambda/EC2 get the ARN + read permission. RDS uses `manage_master_user_password`;
  Secrets Manager values come from `random_password`. Never write a literal secret.
- Generated code must read back through the viewer with no errors, no unresolved
  references and no high findings (pinned for the starter and an every-component
  design in `aws/aws.test.ts`, with the starter's node counts).
- No load test for this target: the Load tab explains why (no honest model).

## Semantics

- A **link** `from → to` means *from uses to*: Compose `depends_on`
  (`service_healthy` if `waitHealthy`), the callee's `connect` env var
  (e.g. `DATABASE_URL`) injected into the caller, and an NGINX route when
  `from` is a proxy (first upstream at `/`, others at `/<name>/`).
- Secrets: template `secrets` keys get `${SVC_SUFFIX:?…}` in compose and a stable
  random value in `.env` (`design.secrets`, created by `ensureSecrets`). Never
  write secret values into `compose.yaml`. A value the user types for such a key
  is ignored, and validate() warns that it is ignored.
- Template placeholders: `connect.value` takes `{name}`, `{secret:SUFFIX}` and
  `{env:KEY}` (the callee's *current* env value, e.g. a renamed `POSTGRES_USER`);
  `healthcheck` takes `{env:KEY}` and `{port}` (container port). The template
  `PORT` env default follows `containerPort`; the static web Dockerfile rewrites
  nginx's `listen 80` when its port is not 80.
- User env values: `$` is escaped as `$$` unless the whole value is a reference
  (`${VAR}`, `${VAR:-x}`, `$VAR`); referenced names get an empty entry in `.env`.
- Ports are emitted as double-quoted scalars (`"80:80"`) — YAML 1.1 base-60 trap.
- Stateful roles (`db cache queue storage monitor`) don't scale with replicas —
  the validator errors on replicas > 1 and the load model treats them as 1.

## Load model (estimates, say so in UI copy)

Per service: capacity μ = replicas × `capacity` (× `cpus` if < 1); own latency S.
Traffic enters at the entry service; a **proxy splits** requests across upstreams
by link weight; any other service makes `calls` requests per handled request.
Each simulated second: backlog += arrivals; serve min(backlog, μ); requests
waiting longer than the timeout are dropped (errors). Queueing delay uses
Sakasegawa's M/M/c approximation `Wq ≈ S·ρ^(√(2(c+1))−1) / (c(1−ρ))`; p95 ≈
1.3·S + 3·Wq + backlog delay. End-to-end latency/success are composed
callee-first (proxy = weighted average, others = sequential calls).
`findCapacity`: saturation = min over services of μ / (arrivals per entry req/s);
sustainable = binary search for the highest rate with ≥ 99% success and p95 ≤ SLO.
Recommendations: scale stateless services to keep ρ ≤ 0.7, sized with the
per-replica capacity (CPU factor included); stateful ones get
"cache / fewer queries / bigger machine"; a published proxy gets "more CPU /
external load balancer". Invalid numbers (NaN, ≤ 0) are clamped inside the model
(validate() reports them), so charts never see NaN/∞/negatives. Traffic entry
falls back to any non-worker/monitor service (`defaultEntryId`). Tests pin the starter design at
**1600 req/s saturation, bottleneck `api`**.

## Real load tests (optional local helper)

The Load tab has a **Simulated | Real (local helper)** switch (`realLoad.ts` mode).
Real mode never contacts anything until the user clicks Connect (`GET /health`),
Run real test (`POST /runs` with `generate()` files + plan + placeholders, then
`GET /runs/:id/events`) or Cancel (`DELETE /runs/:id`), always on
`http://127.0.0.1:<port>` with `Authorization: Bearer <token>`. The token and port live in
the module store only (no localStorage/sessionStorage). SSE is read with `fetch` because
`EventSource` can't send headers.

- State is a module store, not component state, so a run keeps streaming across tab
  switches; only `LoadPanel` and the `RealLoadPanel` components subscribe, never
  `Builder`/`Canvas` (a streaming run must not re-render the canvas).
- Plan: `planStages(pattern, peak, D)` mirrors `rateAt` as k6 `ramping-arrival-rate`
  stages (integer targets, whole seconds, total = D). A proxy entry spreads requests over
  its nginx routes (`/` = first upstream, `/<name>/` others) by link weight.
- Placeholders: services with `build` + a template `build` kind are sent as
  `placeholders`; the helper adds stub sources only when the build context has nothing
  but its Dockerfile.
- Results: at run start the model is computed for the same plan and stored with the run;
  charts draw measured (solid) and model (dashed) in the same `--series-*` colours.
  Measured utilisation = peak `docker stats` CPU / (replicas × CPU limit or 1 core).
  "Max sustainable (measured)" = highest succeeded req/s in a second with < 1% errors,
  p95 ≤ target and no dropped iterations; shown as "≥" if nothing broke.
- Helper side (`helper/`, see root CLAUDE.md + README security model): limits are 5,000
  req/s and 600 s (`HELPER_MAX_RPS` mirrors the first).

## Canvas performance (hard rule — dragging used to be jerky)

- `Canvas` (memo) owns live node positions in local state. Per-frame drag only
  re-renders the canvas; the design receives positions **once** in
  `onNodeDragStop` (keyboard nudges commit from `onNodesChange` when
  `dragging === undefined`).
- `generate()` / `validate()` are memoised on `contentKey` (design without
  x/y) — moving a card must never regenerate files or re-run validation.
- Callbacks passed to `Canvas` must be stable (`useCallback` with functional
  `setState`), and `ctx` must not change during a drag.
- Unchanged services keep the same node object (no re-render of other cards).
- `ctx` values derived from services (e.g. `proxyIds`) are memoised on a content
  string, not on `design.services`, which changes on every drag stop.
- No `snapToGrid` (made motion step in 10 px jumps).

## Deleting

Card trash button (hover/selected), × on a selected connection's label,
Backspace/Delete, or the inspector button — all go through `removeServices` /
`removeLinks`, which keep the removed services/links for the **Undo** toast
(6 s, ⌘/Ctrl+Z). Undo re-inserts only those into the *current* design (ids that
exist again, or links whose endpoint is gone, are skipped), so edits made after
the delete survive. Loading the starter or emptying the canvas clears the toast.
Buttons inside cards need `nodrag nopan` and `stopPropagation`.

## Recipes

- **New component**: add a `Template` in `templates.ts` (unique `id`, `group`,
  icon name that exists in `components/Icon.tsx`, `role`, `perf`). Add a default
  name in `DEFAULT_NAMES` (`design.ts`). If others connect to it, set `connect`.
- **New validation rule**: add to `validate.ts` with a `fix` sentence and the
  `serviceId`/`linkId` so the Problems list can jump to it; add a test case in
  `builder.test.ts`.
- **New generated file**: produce it in `generate()`; the Files tab, zip
  download and "Simulate up" pick it up automatically.
