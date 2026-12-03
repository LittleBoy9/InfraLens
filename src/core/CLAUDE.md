# src/core — the format engine

Pure TypeScript. **No React, no DOM-only APIs, no imports from `features/` or
`components/`** — it must run in Vitest/Node as-is.

## Data model (`model/build.ts`)

Every format becomes the same graph of `InfraNode`s:

- `id` — unique across formats. Conventions:
  - Terraform: real addresses — `aws_vpc.main`, `data.aws_ami.x`, `var.x`,
    `local.x`, `output.x`, `module.m`, nested `module.m.aws_s3_bucket.b`, `provider.aws(.alias)`.
  - Compose: `service.api`, `network.backend`, `volume.pgdata`, `secret.x`,
    `config.x`, `env.VAR`, `host` (prefixed `dir/` when several compose dirs).
  - Dockerfile: `<path>#stage.<name>`, `<path>#image.<ref>` (base image),
    `<path>#arg.<NAME>`, `<path>#image` (final image).
  - Plan JSON (`tfplan`): real instance addresses — `aws_instance.web[0]`,
    `module.net["a"].aws_subnet.x`, module boxes `module.net["a"]`, root `var.x`, `output.x`.
    `isTerraformFamily(format)` covers both Terraform formats (labels, "read" badge, glue).
  - Kubernetes: `k8s.<namespace>.<Kind>.<name>` (namespace defaults to
    `default`), cluster-scoped kinds `k8s.<Kind>.<name>` (`k8s.Namespace.shop`).
  - CloudFormation: `cfn.<LogicalId>`, `cfn.param.<Name>`, `cfn.mapping.<Name>`,
    `cfn.condition.<Name>`, `cfn.output.<Name>`; several root templates → prefixed
    `<path>#cfn.…`; inside an expanded nested stack the stack id is the prefix
    (`cfn.Network.Vpc`, `cfn.Network.output.VpcId`).
  - GitHub Actions: `<path>#workflow` (box), `<path>#job.<key>` (job or matrix box),
    `<path>#job.<key>[i]` (matrix run), `<path>#job.<key>.service.<name>`, `<path>#on.<event>`,
    `<path>#input.<name>`, `<path>#env.<NAME>`, `<path>#action` (action.yml), shared
    `gha.secret.<NAME>`, `gha.var.<NAME>`, `gha.uses.<ref>` (reusable workflow not uploaded).
  - Use `nodeLabel(project, id)` / `displayAddr(id)` for anything shown to users.
- `kind` — `resource | data | module | variable | local | output | provider`.
  The UI keys off kind: resources/modules are cards, variable/local/output/provider
  are pills, `data` is a dashed card ("read" for Terraform, "pull" for Docker).
- `deps: Dep[]` — `{ target, via, attr?, explicit }`. `via` = the setting that
  holds the reference (`vpc_id`, `depends_on (healthy)`, `COPY --from`) and is
  shown on edges and in the details panel. `explicit` = depends_on (dashed edge).
- Presentation overrides (all optional): `kindLabel`, `pillLabel`, `easy`
  (force visible in Easy view), `creatable` (override whether it's a build step),
  `containerRank` (nest others inside it), `glue` (hidden in Easy, drawn as an edge;
  default = Terraform `GLUE_PATTERN`), `requiredHint`, `notes[]`, `secret`,
  `maskLines` (source lines whose values the details panel replaces with ••••,
  via `model/mask.ts`).
- `change?: PlannedChange` (`model/change.ts`: action, before → after attrs already
  masked, reasons) — plan JSON only. `applyAfter?: string[]` replaces `deps` for the
  build order only (a planned delete waits for its former users).
- `line`/`endLine` (1-based, inclusive) must cover the node's whole definition:
  the viewer's code panel links those lines to the node (`model/sourceMap.ts`).
  Nodes that are only referenced, not defined (Compose `env.*`, default network,
  `host`; Dockerfile base images) set `implicit: true` and point at their first
  mention. Ranges for the samples are pinned in `model/sourceMap.test.ts`.
- `format` drives wording via `VERBS[format]` (button labels, `tofu apply` vs
  `docker compose up`, "Creating" vs "Starting").

`buildProject(files, chosenRoot?)`:
0. **Pre-render** (`render/index.ts` `renderSources`): Kustomize overlays and Helm
   charts become synthetic manifest files (see "Renderers" below). They are added to
   `project.files` (`project.rendered` path → `{tool, from, note}`); every uploaded file a
   renderer read is in `project.renderInputs` (path → tool) and is never given to an
   adapter (no standalone duplicates of bases, patches, templates, values).
1. `detectFormat` per file (`adapters/detect.ts`; YAML is Compose only if it has a
   top-level `services:` and no `apiVersion/kind/jobs/on/stages`; `values*.yaml` is never
   Compose; Kubernetes if it has top-level `apiVersion:` + `kind:`, except values.yaml,
   kubeconfig `kind: Config` and tool configs — `isKubernetesYaml`. `Chart.yaml`,
   kustomization files and chart templates (`templates/*.tpl`, `templates/*.yaml` with
   `{{ }}`) are claimed as Kubernetes so uploads of only a chart / overlay are accepted).
   CloudFormation: `looksLikeCloudFormation` — `AWSTemplateFormatVersion`, a SAM
   `Transform`, or a column-0 `Resources:` with indented `Type: AWS::|Alexa::|Custom::`
   (JSON: the same keys), in `.yaml/.yml`, `.json` (after the plan-JSON sniff) and
   `.template`; a `templates/` YAML with `{{resolve:…}}` is CloudFormation, not Helm).
   GitHub Actions (`isGithubActionsYaml`, checked first): top-level `on:` + `jobs:` under
   `.github|.gitea|.forgejo/workflows/`, or anywhere with `runs-on:` / `uses:` and no
   `apiVersion/kind/services/stages/Resources`; `action.yml|yaml` with `runs:`.
   `lib/files.ts` `normalize` never strips a shared `.github` folder (refs are repo-relative).
2. Strips a UTF-8 BOM, runs adapters (each wrapped in try/catch: an adapter
   exception becomes `project.errors` entries, never a crash; Dockerfiles run
   per file), merges nodes, drops deps to missing nodes.
3. **Build order**: collapses deps through non-creatable nodes (vars, locals,
   outputs, expanded modules, `creatable:false`) into `applyDeps` — a dep on an
   expanded module (`depends_on = [module.x]`) expands to every creatable node
   inside it — then
   `wave = longest path` (cycle-safe). `waves[i]` = things done in parallel at step i.
   Uses `n.applyAfter ?? n.deps` per node.
4. `primary` format = most creatable nodes → `project.verbs` (an adapter may return
   `verbs` to override its format's wording; empty `downLabel` hides the reverse run).
5. Root choice: Terraform's root module (`rootKind: 'module'`) wins; otherwise a
   Kustomize overlay (`'overlay'`), otherwise a Helm values file (`'values'`).
   `ROOT_KIND_TEXT` words the top-bar selector and sidebar.

## Adapters

All return `AdapterResult { nodes, errors, unresolved, providers?, rootDir?, rootCandidates? }`.

- `terraform.ts` — uses `parser/hcl.ts` (structural, tolerant, line-accurate).
  `scanRefs` finds traversals in code with string literals blanked by `codeOnly`
  (position-preserving, so `index` = the raw `[…]` after a block address). Local
  modules (`source = "./..."` present in the upload) are expanded with an id prefix;
  module call arguments feed the child's `var.*`; `module.m.out` resolves to
  `module.m.output.out`. `override.tf` / `*_override.tf` merge into the matching block
  (`mergeOverrides`: attributes by name, nested block types wholesale). `provider =
  x.alias` resolves after all files are read. Root module = shallowest dir not used
  as a module (user can switch when several).
  **Evaluation** (`terraformEval.ts`, evaluator in `hcl/`): one `ModEnv` per module
  instance resolves `var.*` (root: `.tfvars` > default; child: the module argument,
  evaluated in the caller with its count/each), `local.*` (lazy, cached, cycles →
  not evaluated + a note on every local in the cycle), `module.x.out` (child outputs),
  `count.index`, `each.*`, `path.*`, `terraform.workspace` = "default"; resources and
  data sources are "known after apply". Known `count` / `for_each` → one node per
  instance: id/name get the key (`aws_subnet.public[0]`, `module.net["a"]`), plus
  `instanceOf` (block address) / `instanceKey`; no `count`/`forEach` on instances.
  Unknown → one block with `count`/`forEach` as before ("×N"). More than
  `MAX_INSTANCES` (50) or none → one block with `instances` + a note; none is
  `creatable: false`. Expanded modules: one box per instance, child prefix
  `module.net["a"].`. Refs: `x[<index>]` evaluated in the referencing copy's context
  (`count.index`, `each.key`) picks that copy; `x`, `x[*]`, `for … in x`, an unknown
  index → every copy (`instancesOf`). `evaluated` (attr → shown text) is set for
  non-literal attributes that evaluate (sensitive vars → "(sensitive)", secret-looking
  names → "(hidden)", unevaluable ones like `file()` are omitted); `resolved` = a
  variable's value when it comes from an expression. `foldBody` sets
  `HclAttribute.constValue` (const mode: root vars, count/each, workspace, resources
  unknown) on copies of the block's attributes for the checks.
- `compose.ts` — `yaml` `parseDocument` + `LineCounter` for line numbers;
  override files merge onto base. `${VAR}` / `${VAR:-x}` / `${VAR:?msg}` →
  `env.*` nodes valued from the file named exactly `.env` in the compose file's
  directory (`.env.example` etc. are ignored). List settings go through
  `asArray` (scalars, maps, null entries tolerated). Services on a single network nest in it
  (`containerRank: 3`). Profiled services are `creatable: false` (plain
  `compose up` skips them). Secret-looking env values are masked in attributes.
  **Multi-file**: the adapter gets every uploaded file (`extraFiles`, so an
  included YAML without `services:` is still found). Files another compose file
  reaches via `include:` / `extends.file` (transitively) are *not* projects of
  their own; the rest are roots, grouped per directory (overrides merge). A
  root loads its includes first (depth-first, `stack` for cycle errors), each
  include entry with its own project dir (`project_directory` or the first
  path's dir) and env (`env_file` or that dir's `.env`), sharing the root's id
  prefix. Conflicts use a load `chain` `[group, file, entry, file …]`: two
  definitions diverging at a file slot (override / multi-path include) merge;
  otherwise it's a `project.errors` conflict unless the definitions are
  identical; the first loaded (the include) wins. `extends` is resolved per
  service before anything else (`composeMerge.ts`: `mergeService` follows the
  Compose merge rules, `rebaseService` fixes relative paths from another file's
  dir); the node keeps its own file/line, inherited attributes point at the
  `extends:` line and a note says `extends base.yml#web`. extends is not a
  start-order dep. Tests: `adapters/compose.test.ts`.
  **Remote sources** (`composeRemote.ts`): an `include:` path or `extends.file` that is
  a git (`https://…/repo.git#ref:path`, `git@host:org/repo.git#ref:path`, `ssh://`,
  `?ref=&subdir=`), OCI (`oci://registry/repo:tag|@digest`) or other URL is parsed by
  `parseRemoteRef` and **never downloaded**. `findProvided` maps it to a project file:
  first the deterministic virtual path `.remote/<host>/<repo>@<ref|HEAD|latest>/<path>`
  (URLs: `.remote/<host>/<url dir>/<file>`; segments sanitised, no `..`), else an
  uploaded `…/<folder>/<path>` whose `<folder>` is `repo`, `repo-<ref>`,
  `repo-<ref without v>` or `repo@<ref>` (case-insensitive, shortest path wins; URL:
  the URL's last dir). A folder path tries compose.yaml, compose.yml,
  docker-compose.yml, docker-compose.yaml. A mapped file goes through the normal
  include machinery (its dir = project dir, its `.env`, conflicts as usual) and is
  never a root. Unmapped: the entry is skipped and a placeholder card
  `remote.<host:repo@ref:path>` (type `REMOTE_INCLUDE_TYPE`, `creatable:false`,
  `easy`) sits on the include line; `depends_on` on an undefined service points at it
  when it is the project's only missing include; a remote `extends.file` gets an
  `extends <svc>` edge to its card. All of them are in `project.remoteIncludes`. The
  viewer's "Provide" dialog uses `placeProvided` to put picked files under the
  virtual folder (in memory with the project; share links carry them like any file).
- `dockerfile.ts` — `parseDockerfile` (continuations, `# escape=`, heredocs).
  Stages link via `FROM <stage>`, `COPY --from`, `RUN --mount=…from=`; stages the
  final image doesn't need are `creatable:false` ("skipped by BuildKit").
- `kubernetes.ts` — all manifests in one run (selectors cross files).
  `parseAllDocuments` + `LineCounter` (per document, `kind: List` items get their
  own lines). Files with `{{ }}` that aren't renderer output (`opts.rendered`) are
  Helm templates outside a chart: one error, file skipped.
  Missing `metadata.name`, non-map documents, YAML errors, duplicates → `errors`,
  never a crash; empty docs are ignored. Edge semantics (apply order, traffic
  flows against the arrows like Compose `depends_on`): every namespaced object
  → its Namespace (`containerRank: 2`, so it is the Easy-view box; undeclared
  non-default namespaces become `creatable:false` stand-ins); workloads (anything
  with a pod template) → ConfigMaps/Secrets (env `valueFrom`, `envFrom`,
  volumes, projected, `imagePullSecrets`), PVCs, ServiceAccount; Service →
  workloads its selector matches (pod template labels, same namespace);
  Ingress → backend Services + TLS Secret; HPA → `scaleTargetRef`;
  NetworkPolicy / PDB → selected workloads (+ `from`/`to` pod peers);
  RoleBinding → role + ServiceAccount subjects; custom resources → their CRD
  (scope from the CRD). StatefulSet `volumeClaimTemplates` become PVC nodes that
  depend on the StatefulSet. Env values naming a Service (`http://api:8080`)
  only add a note — making them deps would serialise the apply waves. Refs to
  objects not in the upload go to `unresolved` (`optional: true` and the
  `default` ServiceAccount excepted). Secret `data`/`stringData`, secret-looking
  env literals, secret-looking ConfigMap keys and the
  `last-applied-configuration` annotation are redacted in attributes and listed
  in `maskLines`. Kind descriptions/icons: `k8sKindInfo` in `catalog.ts`;
  database-ish images reuse Compose's `SERVICE_KINDS`.
- `githubActions.ts` — all workflows + `action.yml` files in one run (`readGhaFiles` is the
  line-accurate parse the checks reuse). A workflow is a `module` box (`expanded`, so jobs
  nest in both views) whose deps are its trigger pills (Detailed only); `workflow_run` makes
  the trigger depend on the other workflow's box, so its jobs wait for all of those.
  `needs` → dep `needs`; `needs.X.outputs.Y` → extra dep `outputs.Y`; `${{ secrets/vars/
  inputs/env }}` (and `$NAME` of workflow env in scripts) → pills, via = setting or
  `step N · name`. Matrix (`expandMatrix`, GitHub include/exclude rules): 2–12 combinations
  → the job becomes a `module` box of `Matrix run` nodes (implicit, same lines), more or an
  expression → one job with `count`. Services → `creatable:false` cards the job depends on.
  Job `uses:` → the uploaded workflow's box (path from the repo root, else unique basename)
  or a `gha.uses.*` external card; a reusable workflow whose only trigger is `workflow_call`
  and that has exactly one caller gets `applyAfter` = the caller's needs, so the replay runs
  it inside the call. Step `uses: ./dir` → the action.yml (exact, else unique folder suffix).
  Steps are `blocks` of type `step` (attributes `uses`, `run` (line = script start), `if`,
  `with.*`, `env.*`) — the details panel lists them (`features/viewer/StepsSection.tsx`), diff
  compares them. Secret-looking literals and token-shaped strings are masked (`maskLines`,
  also copied onto the box/action node that shows the whole file). Verbs: `Run workflow`, no
  reverse run. Plain-English action / trigger / cron text: `githubActionsCatalog.ts`.
- `tfplan.ts` — `tofu show -json` of a plan (`planned_values` / `resource_changes`) or a
  state (`values.root_module`). `detectFormat` sniffs `.json` content (`looksLikePlanJson`;
  `.tf.json` is not this and stays unsupported); `WANTED_FILE` reads `.json` except known
  config names (`package.json`, `tsconfig*.json` …) and JSON up to 25 MB; non-plan JSON is
  silently ignored, malformed plan JSON becomes an error. Instances come from planned
  values + prior state + every resource change (deletes only exist there). Deps:
  `configuration` expression `references` resolved onto instances in the same module
  instance (module inputs followed through the call's expressions, `module.x.out`
  through the output's expression; `x.y` dropped when `x.y[0]` / `x.y.attr` is listed),
  `depends_on`, plus `prior_state` `depends_on` (covers refs through locals, which plan
  JSON doesn't export). Masking happens here (`showValue`): sensitive wins over unknown,
  and plan nodes never show a source snippet (the file holds raw secrets, often on one
  line). Plan order: only changed instances are creatable; deletes/forgets use
  `applyAfter` = their users, everything else ignores deps on removed objects. A
  replacement is one step; create_before_destroy timing isn't modelled.

- `cloudformation.ts` — all templates in one run. `parseTemplate` = `yaml`
  `parseDocument` with `customTags` (`CFN_TAGS`): every short form (`!Ref`, `!GetAtt a.b`
  and list form, `!Sub` string / `[string, vars]`, `!If` … `!Condition`) resolves to its
  long form, so the rest only sees `{ Ref }` / `{ 'Fn::X': … }`; JSON goes through the same
  parser (line numbers for free). Parameters = `variable` (`pillLabel: param`, Default as
  value, `NoEcho` masked), Mappings / Conditions = `local`, Outputs = `output` (Export
  noted). References are collected after every node exists (`jobs`): `Ref` / `GetAtt` /
  `Sub ${X}` / `${X.Attr}` (pseudo params and `${!x}` ignored), `FindInMap` → mapping,
  `If` / `Condition` → condition, `DependsOn` explicit, resource `Condition:` → dep + note.
  `via` = top-level property name. Nested stacks (`AWS::CloudFormation::Stack`
  TemplateURL, SAM `Application` Location; relative path or a unique file name in the
  upload) are expanded `module` nodes like local Terraform modules: parent `Parameters`
  feed the child's param nodes, `GetAtt Stack.Outputs.X` → the child's output; templates
  used as children are not roots. `Fn::ImportValue` is matched against `Export.Name` of
  the *other* templates by literal parts (`${AWS::StackName}` = wildcard, `Ref` param →
  its Default); one match → dep on that output, else `unresolved`. SAM: Api / HttpApi
  events without RestApiId/ApiId create the implicit `ServerlessRestApi` /
  `ServerlessHttpApi` (`implicit: true`); APIs depend on their functions (like a K8s
  Service on its pods); generated names (`FnRole`, `ApiProdStage`) resolve to their
  source. Literal secret-named properties are masked (`maskLines`). Types: `cfnTypeInfo`
  in `catalog.ts` (Terraform twin via `CFN_TO_TF` for name / rank / glue, `CFN_EXACT` for
  CloudFormation-only and SAM types, a generic fallback through the Terraform `RULES`).
  Tests: `adapters/cloudformation.test.ts`.

### Recipe: add a format

1. Add to `Format` + `VERBS` + `FORMAT_LABEL` in `model/build.ts`.
2. Teach `detectFormat` (and `WANTED_FILE` if new extensions) — be strict so
   other YAML isn't misread.
3. `adapters/<format>.ts` returning `AdapterResult`; pick id conventions, set
   `kindLabel`, `category` (`model/catalog.ts`), `icon` (must exist in
   `components/Icon.tsx`), `deps` with meaningful `via`.
4. Wire it in `buildProject`; add cross-format links there if any.
5. `CodeView` language (`project.langOf`) and a sample in `src/samples/` +
   assertions in `model/build.test.ts`; landing `FORMATS` list.

## Renderers (`render/`)

Pure TS, run before the adapters; output paths come from `freePath` (never collide
with an upload). Errors go to `project.errors` with the input's file/line; a renderer
never throws.

- `kustomize.ts` — every kustomization (`kustomization.yaml|yml`, `Kustomization`) is
  built like `kustomize build` into `<dir>/rendered/kustomize-build.yaml` (one stream,
  each object preceded by `# Source: <file>`). Order per level: resources/bases →
  components (built on top of the accumulated objects) → generators → SMP patches →
  `patches` → namespace → prefix/suffix (`renameRefs`, the reference list is in the file
  header) → labels → annotations → `patchesJson6902` → replicas → images; name hash
  suffixes (sha256, kustomize's encoding) are added once at the root, refs follow.
  Objects keep every name they had (`names`), so patches/replicas may use the old one.
  Roots = kustomizations no other one uses; roots that read a common file are overlays
  of one app → `rootCandidates` (first sorted is the default), unrelated roots all build.
- `patch.ts` — `strategicMerge` (maps merge, `null` deletes, merge keys per list in
  `MERGE_KEYS`, `$patch: delete|replace`) and `jsonPatch` (RFC 6902, throws readable errors).
- `gotemplate.ts` — Go `text/template` lexer/parser/evaluator + Sprig/Helm functions
  (`Engine.builtins`). Errors are `TemplateError(message, file, line)`; unknown
  functions are errors, never silently empty. Data methods (`.Files.Get`,
  `.Capabilities.APIVersions.Has`) are own non-enumerable functions; field access only
  reads own keys. Missing keys print as empty (Helm's `missingkey=zero` behaviour).
- `helm.ts` — charts = `Chart.yaml` folders not inside another chart's `charts/`.
  Values: `values.yaml` ⊕ chosen `values-*.yaml` (`rootCandidates` when a chart has
  several) ⊕ what a parent passes (subchart by name/alias, `global`, `condition`).
  All templates of a chart and its subcharts share one define namespace (parent wins);
  each template file is also a define named `<chart>/templates/<file>`. Output:
  `<chart>/rendered/templates/<file>` with a `# Source:` header; empty output (switched
  off by values) is dropped. Library charts render nothing.
- Tests: `render/*.test.ts`; samples `samples/helm.ts`, `samples/kustomize.ts`.

## Catalog (`model/catalog.ts`)

`typeInfo(type)` → friendly name, category, description, icon, provider. Exact
entries for common AWS/Azure/GCP/K8s types, regex `RULES` for the long tail
(order matters: serverless before network so `api_gateway` isn't "network").
`GLUE_PATTERN` = association/attachment types turned into edges in Easy view.
`CONTAINER_RANK` = nesting (RG 1 > VPC/VNet/namespace 2 > subnet 3).

## Views (`model/view.ts`) and layout (`model/layout.ts`)

- Easy: resources + modules (+ `easy` nodes); vars/locals/outputs/data/glue
  hidden and edges collapsed through them; containment from container ranks
  (same module only; multiple candidates → common ancestor); edges implied by
  nesting are dropped.
- Detailed: everything, every edge labelled; only expanded modules are boxes.
- Both: a reference to an expanded module is an edge to its box (not passed
  through), and the box's own deps (`depends_on`, `count`) are drawn into it.
  Module boxes never nest by container rank. Catalog/rank lookups use
  `Object.hasOwn` (types like `constructor` must not hit the prototype).
- Layout: ELK layered with `INCLUDE_CHILDREN`; edges placed in their LCA
  container; `layoutBest('AUTO')` lays out both directions and keeps the one
  that fits the canvas at a larger zoom (DOWN must win by >10%).
- Engine: `layoutView`/`layoutBest` take an optional `ElkEngine` per direction and
  an `AbortSignal`. The default `inThreadElk` dynamic-imports `elk.bundled.js` on
  first use (Node/tests, fallback). The viewer passes Web Worker engines
  (`features/viewer/diagram/layoutWorker.ts`). Once the signal is aborted a failed
  layout rethrows instead of warning and retrying flat.

## Diff (`model/diff.ts`)

`diffProjects(before, after)` → `added | removed | changed | unchanged` per node id
(rename = removed + added). `changed` = flattened settings differ (attributes,
nested blocks as `type[n].attr`, repeated names as `RUN #2`, a variable's resolved
value as `(value)`; whitespace and line numbers ignored) or deps differ. Secret-
looking names, `sensitive` variables and values the adapters already masked come
out as `MASK` on both sides. `merged` = after's nodes + removed ones (deps
unioned, never mutating either input). `computeDiffView(diff, mode, onlyChanges)`
runs `computeView` on merged/before/after and marks view edges present in only
one version.

## Export (`export/`)

Diagram-as-code from a `ViewGraph` (what's on screen, Easy or Detailed):
- `mermaid.ts` → `flowchart LR|TB` (the direction the canvas used). Containers are
  nested `subgraph`s; labels = name + caption (`common.ts` `nodeCaption`, same
  text as the card); `ref` edges `-->`, explicit/glue `-.->`; edge labels in
  Detailed (glue always). Text goes through `mermaidText` (Mermaid `#…;`
  entities). Edges between a subgraph and its own contents are emitted as a
  `%%` comment (Mermaid can't draw them).
- `drawio.ts` → uncompressed `.drawio` (mxGraphModel). Needs positions: the
  viewer passes the laid-out React Flow nodes (relative to their container, like
  ELK); containers are `swimlane` cells and children are parented to them.
  Labels are HTML (`html=1`): HTML-escape the text, then XML-escape the attribute.
- Ids come from `safeIds` (`n_<sanitised>`, unique); output order is sorted by id
  so re-exports diff cleanly.
- `svg.ts` → standalone vector SVG (`toVectorSvg`): real `<rect>/<text>/<path>`, no
  foreignObject or external refs, so it opens as editable shapes in Inkscape /
  Illustrator / Figma (tens of kB instead of MBs). Takes the same relative positions
  as draw.io (converted to absolute, parents first) plus the layout direction; edges
  are React Flow's bezier (`getBezierPath`, curvature 0.3) ported here, attached 2 px
  outside the box like the canvas handles — keep it in sync with `diagram/edges.tsx`.
  Card geometry mirrors `.tnode` / `.tcontainer` in `app.css`. The viewer passes the
  theme's resolved tokens (`palette`, default = light), a canvas text measurer and the
  icon shapes read from the rendered lucide `<svg>`s (tags/attributes allowlisted).
  Transient states (selection, sim, diff, security badges) are not exported.
- PNG / Copy PNG are raster captures in the viewer (`Diagram` handle `capture()` +
  html-to-image in `features/viewer/exportDiagram.ts`).

## Checks (`checks/`)

Static security / best-practice hints: `runChecks(project) → Finding[]`
(`{ id, ruleId, severity: high|medium|low, nodeId, title, why, fix, file, line? }`),
plus `issuesByNode` / `countBySeverity` for the UI.

- Rules are data: `{ id, format, severity, title, why, fix, check(project) → Hit[] }`
  in `terraform.ts`, `compose.ts`, `dockerfile.ts`, `kubernetes.ts`, `cloudformation.ts`, `githubActions.ts`; a `Hit` may override any text
  or the severity (e.g. port 22 = high, 8080 = medium). `runChecks` skips rules
  whose format isn't present and swallows a rule's exception.
- **Only values the code fixes fire.** Deploy-time inputs (`var.x`, `${VAR}`, `$ARG`)
  are never flagged. Terraform rules read node `attributes`/`blocks` through
  `val(a)` = `a.constValue ?? a.expr`: literals, plus expressions folded from locals /
  functions of literals / child-module arguments (never root variables: `-var` /
  `TF_VAR_` can override a default or .tfvars). Hard-coded secret rules stay literal-only.
  Findings on copies of one count / for_each block are reported once, on the first copy
  (`runChecks` dedupes by `instanceOf`). Compose, Dockerfile and Kubernetes rules re-read
  `project.files` (adapter attributes are masked/truncated) and map back to the
  adapter's ids. Kubernetes: `k8sObjects` (per document, `kind: List` items,
  Helm templates and `renderInputs` skipped, rendered files read) and pod-spec helpers per workload kind; a container's
  `securityContext` wins over the pod's; `$(VAR)` env values are references.
  CloudFormation: `cfnResources` re-parses each template (`parseTemplate`) and maps
  resources to nodes by file + logical id (a template used by two nested stacks gets
  both); intrinsic functions are references, never flagged. Tests: `checks/cloudformation.test.ts`.
- GitHub Actions rules re-read files with `readGhaFiles` and attach to the job (or matrix box),
  workflow box or action node. Severity choices are documented at the top of
  `checks/githubActions.ts` (GitHub's own `actions/*` / `github/*` actions and local ones are
  never flagged as unpinned; service-container passwords are not "secrets in the file").
  Tests: `checks/githubActions.test.ts`.
- Secret detection (`secrets.ts`) builds on `looksSecret` but is stricter
  (`auth`-only names and metadata like `password_length`, `*_FILE` don't count).
- Attach a finding to the node the user sees: e.g. an `aws_s3_bucket_acl` hit
  goes on the bucket it references (with the acl's file/line).
- Adding a rule: add a row + check, positive AND negative tests in
  `checks.test.ts` (Kubernetes: `kubernetes.test.ts`). The expected findings on
  the samples are pinned there; a new hit on a sample must be genuinely warranted.

## HCL expressions (`hcl/`)

`expr.ts` parses one expression (templates with `${}` / `%{ if }` / `%{ for }` and
strip markers, heredocs, for expressions, splats, operators, calls with `...`);
nesting deeper than 120 is a syntax error. `eval.ts` `evaluate(src, scope)` never
throws: syntax/type errors, missing keys, unknown functions → `OPAQUE`; a step budget
(200k), nested-evaluation cap and `LIMITS` (10k elements, 1 MB strings) stop runaway
input. Values (`value.ts`): JSON-like, maps are null-prototype; `Unknown` has three
kinds (`apply` "known after apply", `sensitive`, `opaque` "not evaluated"), the
strongest wins when combined. `functions.ts` = the supported built-ins (pure; regex
`replace`, `file`, `templatefile`, time/uuid, provider functions are unknown).
Tests: `hcl/eval.test.ts`; adapter expansion in `adapters/terraform.test.ts`.

## Tests

`model/build.test.ts` pins sample node counts, waves and key deps;
`parser/hcl.test.ts` covers heredocs, recovery, helpers. If you change a sample,
update its assertions in the same change.
