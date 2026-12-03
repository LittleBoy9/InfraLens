/**
 * Plain-English knowledge for GitHub Actions: what common actions do, how a `uses:`
 * reference is pinned, what each trigger means and cron schedules in words.
 * Pure data + string helpers (used by the adapter, the checks and the details panel).
 */

// ---------------------------------------------------------------- actions

interface ActionEntry {
  name: string
  desc: string
}

/** keyed by `owner/repo` (or `owner/repo/path` for actions in a sub-folder), lower case */
const ACTIONS: Record<string, ActionEntry> = {
  'actions/checkout': { name: 'Check out the repository', desc: 'Clones the repository into the runner so later steps can read and build the code. By default it fetches only the commit that triggered the run.' },
  'actions/setup-node': { name: 'Set up Node.js', desc: 'Installs the requested Node.js version (and optionally restores the npm / pnpm / yarn cache).' },
  'actions/setup-python': { name: 'Set up Python', desc: 'Installs the requested Python version and puts it on the PATH (optionally caching pip downloads).' },
  'actions/setup-go': { name: 'Set up Go', desc: 'Installs the requested Go toolchain (optionally caching modules and the build cache).' },
  'actions/setup-java': { name: 'Set up Java', desc: 'Installs a JDK (Temurin, Zulu …) and can cache Maven / Gradle dependencies.' },
  'actions/setup-dotnet': { name: 'Set up .NET', desc: 'Installs the .NET SDK.' },
  'actions/cache': { name: 'Cache files', desc: 'Restores a folder (dependencies, build output) saved by an earlier run with the same key, and saves it again at the end of the job. Speeds up builds.' },
  'actions/upload-artifact': { name: 'Upload artifact', desc: 'Saves files produced by the job (build output, reports) so later jobs can download them and people can grab them from the run page.' },
  'actions/download-artifact': { name: 'Download artifact', desc: 'Fetches files that an earlier job in the same run uploaded with upload-artifact.' },
  'actions/github-script': { name: 'Run a GitHub API script', desc: 'Runs a small JavaScript snippet with an authenticated GitHub API client (comment on PRs, add labels …).' },
  'actions/configure-pages': { name: 'Configure GitHub Pages', desc: 'Reads the GitHub Pages settings of the repository for the deploy steps.' },
  'actions/upload-pages-artifact': { name: 'Upload Pages artifact', desc: 'Packages a folder as the site that deploy-pages publishes.' },
  'actions/deploy-pages': { name: 'Deploy to GitHub Pages', desc: 'Publishes the uploaded Pages artifact as the live site.' },
  'actions/labeler': { name: 'Label pull requests', desc: 'Adds labels to pull requests based on the files they change.' },
  'actions/stale': { name: 'Mark stale issues', desc: 'Comments on and closes issues / pull requests without recent activity.' },
  'actions/dependency-review-action': { name: 'Dependency review', desc: 'Fails a pull request that adds dependencies with known vulnerabilities or disallowed licences.' },
  'actions/attest-build-provenance': { name: 'Attest build provenance', desc: 'Creates a signed statement of how an artifact was built (SLSA provenance), verifiable later with gh attestation verify.' },
  'github/codeql-action/init': { name: 'Start CodeQL', desc: 'Prepares CodeQL static analysis for the languages of the repository.' },
  'github/codeql-action/analyze': { name: 'CodeQL analysis', desc: 'Runs the CodeQL queries and uploads security findings to the Security tab.' },
  'github/codeql-action/upload-sarif': { name: 'Upload SARIF', desc: 'Uploads results from another scanner to GitHub code scanning.' },
  'docker/setup-buildx-action': { name: 'Set up Docker Buildx', desc: 'Starts a BuildKit builder so later steps can build multi-platform images with caching.' },
  'docker/setup-qemu-action': { name: 'Set up QEMU', desc: 'Installs CPU emulators so Buildx can build images for other architectures (e.g. arm64 on an x86 runner).' },
  'docker/login-action': { name: 'Log in to a registry', desc: 'Logs Docker in to a container registry (Docker Hub, GHCR, ECR …) so images can be pushed or private ones pulled.' },
  'docker/metadata-action': { name: 'Image tags and labels', desc: 'Works out image tags (branch, semver, sha …) and OCI labels from the Git context.' },
  'docker/build-push-action': { name: 'Build and push image', desc: 'Builds a Docker image with BuildKit and (optionally) pushes it to a registry.' },
  'aws-actions/configure-aws-credentials': { name: 'Configure AWS credentials', desc: 'Gives the job AWS credentials, ideally by assuming an IAM role through GitHub OIDC (no long-lived keys stored as secrets).' },
  'aws-actions/amazon-ecr-login': { name: 'Log in to Amazon ECR', desc: 'Logs Docker in to an Amazon ECR registry with the AWS credentials of the job.' },
  'aws-actions/amazon-ecs-deploy-task-definition': { name: 'Deploy to Amazon ECS', desc: 'Registers a new ECS task definition and updates the service to roll it out.' },
  'azure/login': { name: 'Log in to Azure', desc: 'Signs the job in to Azure (OIDC federated credentials or a service principal).' },
  'azure/webapps-deploy': { name: 'Deploy to Azure Web Apps', desc: 'Deploys a package or container to an Azure App Service.' },
  'google-github-actions/auth': { name: 'Authenticate to Google Cloud', desc: 'Gives the job Google Cloud credentials, ideally through Workload Identity Federation (OIDC).' },
  'google-github-actions/setup-gcloud': { name: 'Set up gcloud', desc: 'Installs and configures the Google Cloud CLI.' },
  'google-github-actions/deploy-cloudrun': { name: 'Deploy to Cloud Run', desc: 'Deploys a container image to a Cloud Run service.' },
  'hashicorp/setup-terraform': { name: 'Set up Terraform', desc: 'Installs the Terraform CLI (and optionally a wrapper that exposes plan output to later steps).' },
  'opentofu/setup-opentofu': { name: 'Set up OpenTofu', desc: 'Installs the OpenTofu CLI.' },
  'pnpm/action-setup': { name: 'Set up pnpm', desc: 'Installs the pnpm package manager.' },
  'oven-sh/setup-bun': { name: 'Set up Bun', desc: 'Installs the Bun JavaScript runtime.' },
  'softprops/action-gh-release': { name: 'Create a GitHub release', desc: 'Creates (or updates) a GitHub release for a tag and uploads files to it.' },
  'codecov/codecov-action': { name: 'Upload coverage to Codecov', desc: 'Sends test coverage reports to Codecov.' },
  'peter-evans/create-pull-request': { name: 'Open a pull request', desc: 'Commits changes made by the job to a branch and opens (or updates) a pull request.' },
  'azure/setup-kubectl': { name: 'Set up kubectl', desc: 'Installs the kubectl CLI.' },
  'azure/k8s-deploy': { name: 'Deploy to Kubernetes', desc: 'Applies manifests to a Kubernetes cluster and waits for the rollout.' },
  'slackapi/slack-github-action': { name: 'Send a Slack message', desc: 'Posts a message to Slack (webhook or bot token).' },
  'aquasecurity/trivy-action': { name: 'Trivy scan', desc: 'Scans an image, file system or IaC for vulnerabilities and misconfigurations.' },
  'goreleaser/goreleaser-action': { name: 'GoReleaser', desc: 'Builds Go binaries for many platforms and publishes a release.' },
  'changesets/action': { name: 'Changesets release', desc: 'Opens a "version packages" pull request or publishes packages, based on changeset files.' },
}

/** owners whose actions are published by GitHub itself */
const FIRST_PARTY = new Set(['actions', 'github'])

export type PinKind = 'sha' | 'tag' | 'branch' | 'none' | 'local' | 'docker-digest' | 'docker-tag'

export interface ActionRef {
  /** the `uses:` value */
  raw: string
  /** `owner/repo[/path]`, `./local/path` or `docker://image` */
  action: string
  owner?: string
  ref?: string
  pin: PinKind
  /** published by GitHub (`actions/*`, `github/*`) */
  firstParty: boolean
  local: boolean
  docker: boolean
  /** reusable workflow (`…/.github/workflows/x.yml@ref`) */
  workflow: boolean
}

const BRANCHY = /^(main|master|develop|dev|trunk|next|latest|stable|head|release|releases\/.*|feature\/.*)$/i

/** parse `owner/repo@ref`, `./path`, `docker://image:tag` into how it is pinned */
export function parseUses(uses: string): ActionRef {
  const raw = uses.trim()
  if (raw.startsWith('./') || raw.startsWith('../')) return { raw, action: raw, pin: 'local', firstParty: false, local: true, docker: false, workflow: /\.ya?ml$/i.test(raw) }
  if (/^docker:\/\//i.test(raw)) {
    const img = raw.replace(/^docker:\/\//i, '')
    return { raw, action: raw, pin: img.includes('@sha256:') ? 'docker-digest' : 'docker-tag', firstParty: false, local: false, docker: true, workflow: false }
  }
  const at = raw.lastIndexOf('@')
  const action = at > 0 ? raw.slice(0, at) : raw
  const ref = at > 0 ? raw.slice(at + 1) : undefined
  const owner = action.split('/')[0]
  const pin: PinKind = !ref ? 'none' : /^[0-9a-f]{40}$/i.test(ref) ? 'sha' : /^v?\d+(\.\d+)*([-.+][\w.-]+)?$/.test(ref) ? 'tag' : BRANCHY.test(ref) ? 'branch' : 'tag'
  return { raw, action, owner, ref, pin, firstParty: FIRST_PARTY.has(owner.toLowerCase()), local: false, docker: false, workflow: /\/\.github\/workflows\/[^/]+\.ya?ml$/i.test(action) }
}

/** "pinned to a commit SHA" / "tag v4" / "branch main (moves with every push)" */
export function pinText(r: ActionRef): string {
  switch (r.pin) {
    case 'sha':
      return `pinned to commit ${r.ref!.slice(0, 7)}`
    case 'tag':
      return `tag ${r.ref} (can be moved by the owner)`
    case 'branch':
      return `branch ${r.ref} (changes with every push)`
    case 'none':
      return 'no version'
    case 'local':
      return 'in this repository'
    case 'docker-digest':
      return 'image pinned by digest'
    case 'docker-tag':
      return 'image tag (can change)'
  }
}

export interface ActionInfo {
  name: string
  desc: string
}

/** friendly name + description for a `uses:` value (generic text for unknown actions) */
export function actionInfo(uses: string): ActionInfo {
  const r = parseUses(uses)
  if (r.local) return { name: `Local action ${r.action}`, desc: `An action defined in this repository (${r.action}/action.yml).` }
  if (r.docker) return { name: `Container ${r.action.replace(/^docker:\/\//i, '')}`, desc: 'Runs this Docker image as the step.' }
  const key = r.action.toLowerCase()
  if (Object.hasOwn(ACTIONS, key)) return ACTIONS[key]
  const repo = key.split('/').slice(0, 2).join('/')
  if (Object.hasOwn(ACTIONS, repo)) return ACTIONS[repo]
  return {
    name: r.action,
    desc: `A ${r.firstParty ? 'GitHub-published' : 'third-party'} action from github.com/${r.action.split('/').slice(0, 2).join('/')}. Its code runs inside the job with access to the job's token and any secrets passed to it.`,
  }
}

// ---------------------------------------------------------------- triggers

export const TRIGGERS: Record<string, { label: string; icon: string; desc: string }> = {
  push: { label: 'push', icon: 'GitBranch', desc: 'Runs when commits or tags are pushed.' },
  pull_request: { label: 'pull request', icon: 'GitPullRequest', desc: 'Runs for pull requests, against the merge commit. Pull requests from forks get a read-only token and no secrets.' },
  pull_request_target: { label: 'pull_request_target', icon: 'GitPullRequest', desc: 'Runs for pull requests in the context of the base repository: with a write token and the repository secrets, even for pull requests from forks. Never build or run the pull request\'s code here.' },
  schedule: { label: 'schedule', icon: 'CalendarClock', desc: 'Runs on a timer (cron, always UTC) on the default branch.' },
  workflow_dispatch: { label: 'manual', icon: 'MousePointerClick', desc: 'Can be started by hand (the "Run workflow" button, gh workflow run or the API), optionally with inputs.' },
  workflow_call: { label: 'workflow_call', icon: 'Workflow', desc: 'A reusable workflow: other workflows call it as a job with `uses:`.' },
  workflow_run: { label: 'workflow_run', icon: 'Workflow', desc: 'Runs after another workflow has run (or completed). It has access to secrets even when the other run came from a fork.' },
  release: { label: 'release', icon: 'Tag', desc: 'Runs when a GitHub release is created, published or edited.' },
  repository_dispatch: { label: 'repository_dispatch', icon: 'Webhook', desc: 'Runs when an external system sends a repository_dispatch event through the API.' },
  issues: { label: 'issues', icon: 'CircleDot', desc: 'Runs when issues are opened, edited, labelled …: anyone who can open an issue can trigger it.' },
  issue_comment: { label: 'issue comment', icon: 'MessageSquare', desc: 'Runs when someone comments on an issue or pull request: anyone who can comment can trigger it.' },
  merge_group: { label: 'merge queue', icon: 'GitMerge', desc: 'Runs for the merge queue, before a pull request is merged.' },
  pull_request_review: { label: 'PR review', icon: 'GitPullRequest', desc: 'Runs when a pull request review is submitted, edited or dismissed.' },
  pull_request_review_comment: { label: 'PR review comment', icon: 'MessageSquare', desc: 'Runs when someone comments on the diff of a pull request.' },
  discussion: { label: 'discussion', icon: 'MessageSquare', desc: 'Runs when a discussion is created or changed.' },
  discussion_comment: { label: 'discussion comment', icon: 'MessageSquare', desc: 'Runs when someone comments on a discussion.' },
  create: { label: 'create', icon: 'GitBranch', desc: 'Runs when a branch or tag is created.' },
  delete: { label: 'delete', icon: 'GitBranch', desc: 'Runs when a branch or tag is deleted.' },
  deployment: { label: 'deployment', icon: 'Rocket', desc: 'Runs when a deployment is created.' },
  deployment_status: { label: 'deployment status', icon: 'Rocket', desc: 'Runs when a deployment changes status.' },
  page_build: { label: 'page build', icon: 'Globe', desc: 'Runs after a GitHub Pages build.' },
  fork: { label: 'fork', icon: 'GitBranch', desc: 'Runs when someone forks the repository.' },
  watch: { label: 'star', icon: 'Sparkles', desc: 'Runs when someone stars the repository.' },
}

export const triggerInfo = (event: string) =>
  Object.hasOwn(TRIGGERS, event) ? TRIGGERS[event] : { label: event, icon: 'Webhook', desc: `Runs on the "${event}" event.` }

/** events that anyone on the internet can cause on a public repository */
export const PUBLIC_TRIGGERS = new Set(['pull_request', 'pull_request_target', 'issues', 'issue_comment', 'discussion', 'discussion_comment', 'fork', 'watch', 'pull_request_review', 'pull_request_review_comment'])

// ---------------------------------------------------------------- cron

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = ['', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const pad = (n: string) => n.padStart(2, '0')

function dayList(f: string): string | undefined {
  const name = (d: string) => {
    const i = /^\d+$/.test(d) ? Number(d) % 7 : DAYS.findIndex((x) => x.slice(0, 3).toLowerCase() === d.toLowerCase())
    return i >= 0 ? DAYS[i] : undefined
  }
  if (f === '1-5') return 'Monday to Friday'
  if (f === '0,6' || f === '6,0') return 'Saturday and Sunday'
  const range = /^(\w+)-(\w+)$/.exec(f)
  if (range) {
    const a = name(range[1])
    const b = name(range[2])
    return a && b ? `${a} to ${b}` : undefined
  }
  const parts = f.split(',').map(name)
  if (parts.some((p) => !p)) return undefined
  return parts.length === 1 ? `every ${parts[0]}` : parts.slice(0, -1).join(', ') + ' and ' + parts.at(-1)
}

/**
 * A cron expression in plain English ("every day at 03:00 UTC"). Handles the common
 * shapes; anything else comes back as `cron "<expr>" (UTC)`.
 */
export function cronText(expr: string): string {
  const fallback = `cron "${expr.trim()}" (UTC)`
  const f = expr.trim().split(/\s+/)
  if (f.length !== 5) return fallback
  const [min, hour, dom, mon, dow] = f
  const num = (s: string) => /^\d+$/.test(s)
  const anyDate = dom === '*' && mon === '*'
  const step = /^\*\/(\d+)$/
  if (step.test(min) && hour === '*' && anyDate && dow === '*') return `every ${step.exec(min)![1]} minutes`
  if (min === '*' && hour === '*' && anyDate && dow === '*') return 'every minute'
  if (num(min) && hour === '*' && anyDate && dow === '*') return min === '0' ? 'every hour' : `every hour at :${pad(min)}`
  if (num(min) && step.test(hour) && anyDate && dow === '*') return `every ${step.exec(hour)![1]} hours${min === '0' ? '' : ` at :${pad(min)}`}`
  if (!num(min)) return fallback
  let at: string
  if (num(hour)) at = `at ${pad(hour)}:${pad(min)} UTC`
  else if (/^\d+(,\d+)+$/.test(hour)) at = `at ${hour.split(',').map((h) => `${pad(h)}:${pad(min)}`).join(', ')} UTC`
  else return fallback
  if (anyDate && dow === '*') return `every day ${at}`
  if (anyDate) {
    const d = dayList(dow)
    return d ? `${d} ${at}` : fallback
  }
  if (num(dom) && mon === '*' && dow === '*') return `on day ${dom} of every month ${at}`
  if (num(dom) && num(mon) && dow === '*' && Number(mon) >= 1 && Number(mon) <= 12) return `every year on ${MONTHS[Number(mon)]} ${dom} ${at}`
  return fallback
}
