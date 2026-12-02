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
  - Use `nodeLabel(project, id)` / `displayAddr(id)` for anything shown to users.
- `kind` — `resource | data | module | variable | local | output | provider`.
  The UI keys off kind: resources/modules are cards, variable/local/output/provider
  are pills, `data` is a dashed card ("read" for Terraform, "pull" for Docker).
- `deps: Dep[]` — `{ target, via, attr?, explicit }`. `via` = the setting that
  holds the reference (`vpc_id`, `depends_on (healthy)`, `COPY --from`) and is
  shown on edges and in the details panel. `explicit` = depends_on (dashed edge).
- Presentation overrides (all optional): `kindLabel`, `pillLabel`, `easy`
  (force visible in Easy view), `creatable` (override whether it's a build step),
  `containerRank` (nest others inside it), `requiredHint`, `notes[]`, `secret`.
- `change?: PlannedChange` (`model/change.ts`: action, before → after attrs already
  masked, reasons) — plan JSON only. `applyAfter?: string[]` replaces `deps` for the
  build order only (a planned delete waits for its former users).
- `format` drives wording via `VERBS[format]` (button labels, `tofu apply` vs
  `docker compose up`, "Creating" vs "Starting").

`buildProject(files, chosenRoot?)`:
1. `detectFormat` per file (`adapters/detect.ts`; YAML is Compose only if it has a
   top-level `services:` and no `apiVersion/kind/jobs/on/stages`).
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

## Adapters

All return `AdapterResult { nodes, errors, unresolved, providers?, rootDir?, rootCandidates? }`.

- `terraform.ts` — uses `parser/hcl.ts` (structural, tolerant, line-accurate;
  never evaluates expressions). `scanRefs` finds traversals in code with string
  literals blanked by `codeOnly`. Local modules (`source = "./..."` present in the
  upload) are expanded with an id prefix; module call arguments feed the child's
  `var.*`; `module.m.out` resolves to `module.m.output.out`. `override.tf` /
  `*_override.tf` merge into the matching block (`mergeOverrides`: attributes by
  name, nested block types wholesale). `provider = x.alias` resolves after all
  files are read. Root module =
  shallowest dir not used as a module (user can switch when several).
- `compose.ts` — `yaml` `parseDocument` + `LineCounter` for line numbers;
  override files merge onto base. `${VAR}` / `${VAR:-x}` / `${VAR:?msg}` →
  `env.*` nodes valued from the file named exactly `.env` in the compose file's
  directory (`.env.example` etc. are ignored). List settings go through
  `asArray` (scalars, maps, null entries tolerated). Services on a single network nest in it
  (`containerRank: 3`). Profiled services are `creatable: false` (plain
  `compose up` skips them). Secret-looking env values are masked in attributes.
- `dockerfile.ts` — `parseDockerfile` (continuations, `# escape=`, heredocs).
  Stages link via `FROM <stage>`, `COPY --from`, `RUN --mount=…from=`; stages the
  final image doesn't need are `creatable:false` ("skipped by BuildKit").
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

### Recipe: add a format (e.g. Kubernetes)

1. Add to `Format` + `VERBS` + `FORMAT_LABEL` in `model/build.ts`.
2. Teach `detectFormat` (and `WANTED_FILE` if new extensions) — be strict so
   other YAML isn't misread.
3. `adapters/<format>.ts` returning `AdapterResult`; pick id conventions, set
   `kindLabel`, `category` (`model/catalog.ts`), `icon` (must exist in
   `components/Icon.tsx`), `deps` with meaningful `via`.
4. Wire it in `buildProject`; add cross-format links there if any.
5. `CodeView` language (`project.langOf`) and a sample in `src/samples/` +
   assertions in `model/build.test.ts`; landing `FORMATS` list.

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

## Tests

`model/build.test.ts` pins sample node counts, waves and key deps;
`parser/hcl.test.ts` covers heredocs, recovery, helpers. If you change a sample,
update its assertions in the same change.
