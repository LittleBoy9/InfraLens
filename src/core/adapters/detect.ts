import type { Format, SourceFile } from '../model/build'
import { looksLikePlanJson } from './tfplan'

// accept Windows separators too (zips made on Windows can contain `a\\b`)
const base = (p: string) => p.split(/[\\/]/).pop() ?? p

export const isDockerfileName = (p: string) => /^(Dockerfile|Containerfile)(\.[\w.-]+)?$|\.(dockerfile|containerfile)$/i.test(base(p))
export const isYamlName = (p: string) => /\.ya?ml$/i.test(p)

/** Which adapter understands this file (undefined = helper file or unsupported) */
export function detectFormat(f: SourceFile): Format | undefined {
  if (/\.(tf|tofu)$/i.test(f.path)) return 'terraform'
  if (isDockerfileName(f.path)) return 'dockerfile'
  // `tofu show -json` output (plan or state); `.tf.json` config is a different thing and unsupported
  if (/\.json$/i.test(f.path) && !/\.tf\.json$/i.test(f.path)) return looksLikePlanJson(f.content) ? 'tfplan' : undefined
  if (isYamlName(f.path)) {
    const name = base(f.path).toLowerCase()
    if (/^(docker-)?compose([.-][\w.-]+)?\.ya?ml$/.test(name)) return 'compose'
    // any other YAML whose top level has a `services:` map and isn't K8s / CI
    if (/^services\s*:/m.test(f.content) && !/^(apiVersion|kind|jobs|on|stages)\s*:/m.test(f.content)) return 'compose'
  }
  return undefined
}

// JSON files that are never a plan: skip them without reading (others are sniffed by content)
const NOISE_JSON = /(^|[\\/])(package(-lock)?|composer|tsconfig[\w.-]*|jsconfig|bower|lerna|nx|turbo|renovate|\.?eslintrc|\.?prettierrc|\.?babelrc|launch|settings|extensions|manifest|appsettings[\w.-]*|[\w.-]+\.tf|[\w.-]+\.lock)\.json$/i

/** a .json upload that could be a `tofu show -json` plan or state */
export const isPlanJsonCandidate = (p: string) => /\.json$/i.test(p) && !NOISE_JSON.test(p)

/** File names worth reading from an upload */
export const WANTED_FILE = (p: string) =>
  /\.(tf|tofu|tfvars|ya?ml)$/i.test(p) || isDockerfileName(p) || /(^|[\\/])\.env(\.[\w.-]+)?$/.test(p) || isPlanJsonCandidate(p)
