/**
 * Pre-render step of `buildProject`: Kustomize overlays and Helm charts become
 * plain manifests that the Kubernetes adapter reads like uploaded files.
 */
import type { SourceFile } from '../model/build'
import type { RenderOutput, RenderedFile } from './common'
import { renderKustomize } from './kustomize'
import { renderHelm } from './helm'

export type { RenderedFile } from './common'

export interface RenderAll extends Omit<RenderOutput, 'consumed'> {
  /** uploaded files read by a renderer → which one */
  consumed: Map<string, RenderedFile['tool']>
  /** what the root choice selects, when there is one */
  rootKind?: 'overlay' | 'values'
}

export function renderSources(files: SourceFile[], chosenRoot?: string): RenderAll {
  const taken = new Set(files.map((f) => f.path))
  const out: RenderAll = { files: [] as RenderedFile[], consumed: new Map(), errors: [] }
  const add = (r: RenderOutput, tool: RenderedFile['tool'], kind: RenderAll['rootKind']) => {
    out.files.push(...r.files)
    for (const p of r.consumed) if (!out.consumed.has(p)) out.consumed.set(p, tool)
    out.errors.push(...r.errors)
    if (r.rootCandidates?.length && !out.rootCandidates) {
      out.rootCandidates = r.rootCandidates
      out.rootDir = r.rootDir
      out.rootKind = kind
    }
  }
  // Kustomize first: an overlay choice wins over a values-file choice when both exist
  add(renderKustomize(files, chosenRoot, taken), 'kustomize', 'overlay')
  add(renderHelm(files, chosenRoot, taken), 'helm', 'values')
  return out
}
