import type { NodeDiff } from '../../../core/model/diff'

/** what changed in one line, e.g. "2 settings, 1 dependency" */
export function changeSummary(d: NodeDiff): string {
  const parts: string[] = []
  if (d.changes.length) parts.push(`${d.changes.length} setting${d.changes.length > 1 ? 's' : ''}`)
  const deps = d.depsAdded.length + d.depsRemoved.length
  if (deps) parts.push(`${deps} dependenc${deps > 1 ? 'ies' : 'y'}`)
  return parts.join(', ')
}
