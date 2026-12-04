import type { SourceFile } from '../core/model/build'
import type { ViewMode } from '../core/model/view'

/**
 * Every example, loadable by id for deep links (`#example=<id>`), e.g. from the SEO guide
 * pages or a post: https://littleboy9.github.io/InfraLens/#example=kubernetes
 * Each sample is its own lazy chunk, so the landing page doesn't grow.
 */
export const EXAMPLES: Record<string, { name: string; mode: ViewMode; load: () => Promise<SourceFile[]> }> = {
  docker: { name: 'Compose web app', mode: 'easy', load: () => import('./docker').then((m) => m.dockerSample) },
  aws: { name: 'AWS three-tier', mode: 'easy', load: () => import('./aws').then((m) => m.awsSample) },
  azure: { name: 'Azure AKS platform', mode: 'easy', load: () => import('./azure').then((m) => m.azureSample) },
  gcp: { name: 'GCP serverless', mode: 'easy', load: () => import('./gcp').then((m) => m.gcpSample) },
  kubernetes: { name: 'Kubernetes shop', mode: 'easy', load: () => import('./kubernetes').then((m) => m.kubernetesSample) },
  helm: { name: 'Helm chart', mode: 'easy', load: () => import('./helm').then((m) => m.helmSample) },
  kustomize: { name: 'Kustomize overlays', mode: 'easy', load: () => import('./kustomize').then((m) => m.kustomizeSample) },
  cloudformation: { name: 'CloudFormation web stack', mode: 'easy', load: () => import('./cloudformation').then((m) => m.cloudformationSample) },
  githubActions: { name: 'GitHub Actions', mode: 'easy', load: () => import('./githubActions').then((m) => m.githubActionsSample) },
  tfplan: { name: 'Terraform plan', mode: 'easy', load: () => import('./tfplan').then((m) => m.tfplanSample) },
}

/** `#example=aws` → 'aws'; `#builder` / `#builder=aws` → the builder target */
export function parseDeepLink(hash: string): { example: string } | { builder: 'compose' | 'aws' } | null {
  const ex = /^#example=([\w-]+)$/.exec(hash)
  if (ex) return Object.hasOwn(EXAMPLES, ex[1]) ? { example: ex[1] } : null
  const b = /^#builder(?:=(compose|aws))?$/.exec(hash)
  if (b) return { builder: b[1] === 'aws' ? 'aws' : 'compose' }
  return null
}
