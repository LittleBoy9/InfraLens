# src/features/builder — drag-and-drop Compose builder

## Files

| File | Role |
|---|---|
| `templates.ts` | palette components: image, ports, env, secrets, volume, healthcheck, role, `perf` defaults, `connect` (env var a caller gets), starter Dockerfiles |
| `design.ts` | `Design { name, services, links, secrets }`, `newService`, `linkEnv`, `nginxConf`, **`generate()`** → files, `ensureSecrets`, `starterDesign()` |
| `validate.ts` | `validate(design, generated)` → `Issue[]` (error / warning / info, with `fix` text and `serviceId`/`linkId`) |
| `loadModel.ts` | simulated load test: `runLoadTest`, `findCapacity`, `steadyState`, `rateAt` |
| `Builder.tsx` | screen: palette, memoised `Canvas`, right panel tabs (Edit / Files / Problems / Load), undo |
| `builderNodes.tsx` | service card + connection edge, `BuilderContext` (issues, live load, delete callbacks) |
| `panels.tsx` | Inspector (service / link / project), FilesPanel (+ zip download), ProblemsPanel |
| `LoadPanel.tsx`, `charts.tsx` | load-test UI; SVG `LineChart` + `UtilBars` |

Design persists to `localStorage['infralens-builder-v1']` (debounced 400 ms).

## Semantics

- A **link** `from → to` means *from uses to*: Compose `depends_on`
  (`service_healthy` if `waitHealthy`), the callee's `connect` env var
  (e.g. `DATABASE_URL`) injected into the caller, and an NGINX route when
  `from` is a proxy (first upstream at `/`, others at `/<name>/`).
- Secrets: template `secrets` keys get `${SVC_SUFFIX:?…}` in compose and a stable
  random value in `.env` (`design.secrets`, created by `ensureSecrets`). Never
  write secret values into `compose.yaml`.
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
Recommendations: scale stateless services to keep ρ ≤ 0.7; stateful ones get
"cache / fewer queries / bigger machine". Tests pin the starter design at
**1600 req/s saturation, bottleneck `api`**.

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
- No `snapToGrid` (made motion step in 10 px jumps).

## Deleting

Card trash button (hover/selected), × on a selected connection's label,
Backspace/Delete, or the inspector button — all go through `removeServices` /
`removeLinks`, which snapshot the design for the **Undo** toast (6 s, ⌘/Ctrl+Z).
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
