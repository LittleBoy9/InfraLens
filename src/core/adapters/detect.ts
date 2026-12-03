import type { Format, SourceFile } from '../model/build'
import { looksLikePlanJson } from './tfplan'

// accept Windows separators too (zips made on Windows can contain `a\\b`)
const base = (p: string) => p.split(/[\\/]/).pop() ?? p

export const isDockerfileName = (p: string) => /^(Dockerfile|Containerfile)(\.[\w.-]+)?$|\.(dockerfile|containerfile)$/i.test(base(p))
export const isYamlName = (p: string) => /\.ya?ml$/i.test(p)

/** Kustomize's file names (kustomize accepts exactly these three) */
export const isKustomizationFile = (p: string) => /^(kustomization\.ya?ml|Kustomization)$/.test(base(p))
/** Helm chart pieces: Chart.yaml, and templates (incl. `_helpers.tpl`) inside a `templates/` folder */
export const isChartFile = (p: string) => base(p) === 'Chart.yaml'
const isChartTemplate = (f: SourceFile) =>
  /(^|[\\/])templates[\\/]/.test(f.path) &&
  (/\.tpl$/i.test(f.path) || (isYamlName(f.path) && /\{\{[\s\S]*?\}\}/.test(f.content) && !looksLikeCloudFormation(f.content))) // CloudFormation has {{resolve:…}}
/** chart values (`values.yaml`, `values-prod.yaml` …): read by the Helm renderer, never a manifest or a Compose file */
const isValuesFile = (p: string) => /^values([.-][\w.-]+)?\.ya?ml$/i.test(base(p))

/**
 * A CloudFormation / SAM template: `AWSTemplateFormatVersion`, a SAM `Transform`, or a
 * top-level `Resources` map with `Type: AWS::… | Alexa::… | Custom::…` entries. YAML keys
 * must be at column 0 (Serverless Framework's nested `resources: Resources:` is not a template).
 */
export function looksLikeCloudFormation(content: string): boolean {
  if (/^\s*[{[]/.test(content)) {
    if (/"AWSTemplateFormatVersion"\s*:/.test(content)) return true
    return /"Resources"\s*:\s*\{/.test(content) && /"Type"\s*:\s*"(AWS|Alexa|Custom)::[\w:]+"/.test(content)
  }
  if (/^AWSTemplateFormatVersion\s*:/m.test(content)) return true
  if (/^Transform\s*:[^\n]*AWS::Serverless-/m.test(content) || /^Transform\s*:\s*\r?\n\s+-\s*['"]?AWS::Serverless-/m.test(content)) return true
  return /^Resources\s*:/m.test(content) && /^[ \t]+Type\s*:\s*['"]?(AWS|Alexa|Custom)::\w/m.test(content)
}

/** Which adapter understands this file (undefined = helper file or unsupported) */
export function detectFormat(f: SourceFile): Format | undefined {
  if (/\.(tf|tofu)$/i.test(f.path)) return 'terraform'
  if (isDockerfileName(f.path)) return 'dockerfile'
  // Helm charts and Kustomize are rendered into Kubernetes manifests before the adapters run
  if (isKustomizationFile(f.path) || isChartFile(f.path) || isChartTemplate(f)) return 'kubernetes'
  // `tofu show -json` output (plan or state); `.tf.json` config is a different thing and unsupported
  if (/\.json$/i.test(f.path) && !/\.tf\.json$/i.test(f.path)) return looksLikePlanJson(f.content) ? 'tfplan' : looksLikeCloudFormation(f.content) ? 'cloudformation' : undefined
  // CloudFormation templates are often `*.template` (YAML or JSON)
  if (/\.template$/i.test(f.path)) return looksLikeCloudFormation(f.content) ? 'cloudformation' : undefined
  if (isYamlName(f.path)) {
    const name = base(f.path).toLowerCase()
    if (isValuesFile(name)) return undefined
    if (isGithubActionsYaml(f.path, f.content)) return 'github-actions'
    if (/^(docker-)?compose([.-][\w.-]+)?\.ya?ml$/.test(name)) return 'compose'
    // AWSTemplateFormatVersion / SAM Transform / top-level Resources with AWS:: types (keys are capitalised, never Compose or K8s)
    if (looksLikeCloudFormation(f.content)) return 'cloudformation'
    // any other YAML whose top level has a `services:` map and isn't K8s / CI
    if (/^services\s*:/m.test(f.content) && !/^(apiVersion|kind|jobs|on|stages)\s*:/m.test(f.content)) return 'compose'
    if (isKubernetesYaml(f.path, f.content)) return 'kubernetes'
  }
  return undefined
}

/**
 * GitHub Actions: a workflow (top-level `on:` + `jobs:`) under `.github/workflows/` (any prefix),
 * or anywhere when its jobs say `runs-on:` / `uses:` and nothing marks it as another tool's YAML;
 * action metadata `action.yml` with `runs:`. Gitea / Forgejo workflows use the same format.
 */
export function isGithubActionsYaml(path: string, content: string): boolean {
  const p = path.replace(/\\/g, '/')
  if (/^action\.ya?ml$/i.test(base(p))) return /^runs\s*:/m.test(content) && !/^(apiVersion|kind|services)\s*:/m.test(content)
  if (!/^jobs\s*:/m.test(content) || !/^(on|"on"|'on')\s*:/m.test(content)) return false
  if (/(^|\/)\.(github|gitea|forgejo)\/workflows\/[^/]+$/.test(p)) return true
  return /^[\s-]+(runs-on|uses)\s*:/m.test(content) && !/^(apiVersion|kind|services|stages|Resources|AWSTemplateFormatVersion)\s*:/m.test(content)
}

// JSON files that are never a plan: skip them without reading (others are sniffed by content)
const NOISE_JSON = /(^|[\\/])(package(-lock)?|composer|tsconfig[\w.-]*|jsconfig|bower|lerna|nx|turbo|renovate|\.?eslintrc|\.?prettierrc|\.?babelrc|launch|settings|extensions|manifest|appsettings[\w.-]*|[\w.-]+\.tf|[\w.-]+\.lock)\.json$/i

/** a .json upload that could be a `tofu show -json` plan or state */
export const isPlanJsonCandidate = (p: string) => /\.json$/i.test(p) && !NOISE_JSON.test(p)

// tool config files that look like manifests (apiVersion + kind) but are never applied to a cluster
const NOT_MANIFEST_NAME = /^(chart|values([.-][\w.-]+)?|kustomization|skaffold|kind-config|k3d[\w.-]*|\.gitlab-ci|\.pre-commit-config)\.ya?ml$/i
const NOT_MANIFEST_KIND = /^(Config|Kustomization|Component|Chart)$/
const NOT_MANIFEST_API = /^(kustomize\.config\.k8s\.io|skaffold|kind\.x-k8s\.io|k3d\.io|ctlptl\.dev)\b/

/**
 * Kubernetes manifest: some YAML document has a top-level `apiVersion:` and `kind:`.
 * Chart.yaml / values.yaml, kubeconfig (`kind: Config`), Kustomize and tool configs are not
 * manifests (Chart.yaml / kustomization files are claimed earlier, for the renderers). Helm templates
 * (`{{ }}`) are claimed: inside a chart they are rendered, outside one the adapter reports them.
 */
export function isKubernetesYaml(path: string, content: string): boolean {
  if (NOT_MANIFEST_NAME.test(base(path))) return false
  // `.github/workflows/*.yml` etc. never have apiVersion/kind, but be explicit
  if (/(^|\/)\.github\//.test(path.replace(/\\/g, '/'))) return false
  const kinds = [...content.matchAll(/^kind\s*:\s*['"]?([^\s'"#]*)/gm)].map((m) => m[1])
  const apis = [...content.matchAll(/^apiVersion\s*:\s*['"]?([^\s'"#]*)/gm)].map((m) => m[1])
  if (!kinds.length || !apis.length) return false
  const helm = /\{\{[\s\S]*?\}\}/.test(content)
  if (!helm && kinds.every((k) => NOT_MANIFEST_KIND.test(k))) return false
  if (!helm && apis.every((a) => NOT_MANIFEST_API.test(a))) return false
  return true
}

/**
 * File names worth reading from an upload. Besides configs: Helm `_helpers.tpl`, an extension-less
 * `Kustomization`, and `*.env` / `*.properties` files that Kustomize generators read.
 */
export const WANTED_FILE = (p: string) =>
  /\.(tf|tofu|tfvars|ya?ml|tpl|properties|env|template)$/i.test(p) ||
  isDockerfileName(p) ||
  /(^|[\\/])\.env(\.[\w.-]+)?$/.test(p) ||
  /(^|[\\/])Kustomization$/.test(p) ||
  isPlanJsonCandidate(p)
