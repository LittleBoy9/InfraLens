import { useCallback, useMemo, useState } from 'react'
import { buildProject, type Project, type SourceFile } from '../../../core/model/build'
import { computeDiffView, diffProjects } from '../../../core/model/diff'
import type { ViewMode } from '../../../core/model/view'
import type { DiagramDiff } from '../diagram/context'
import './diff.css'

export type Side = 'before' | 'after'

export interface CompareInput {
  files: SourceFile[]
  name: string
  /** which side the newly added version is; the open project is the other one */
  uploaded: Side
}

/** the other version, built with the same Terraform root folder as the open project when it has one */
function buildOther(files: SourceFile[], rootDir: string): Project {
  const p = buildProject(files)
  return p.rootDir !== rootDir && p.rootCandidates.includes(rootDir) ? buildProject(files, rootDir) : p
}

/** Compare-mode state for the viewer: the other version, the diff and the merged diagram view. */
export function useCompare(project: Project, currentName: string, mode: ViewMode) {
  const [input, setInput] = useState<CompareInput | null>(null)
  const [onlyChanges, setOnlyChanges] = useState(false)

  const other = useMemo(() => (input ? buildOther(input.files, project.rootDir) : null), [input, project.rootDir])
  const diff = useMemo(() => {
    if (!input || !other) return null
    return input.uploaded === 'after' ? diffProjects(project, other) : diffProjects(other, project)
  }, [input, other, project])
  const diffView = useMemo(() => (diff ? computeDiffView(diff, mode, onlyChanges) : null), [diff, mode, onlyChanges])
  const diagram: DiagramDiff | null = useMemo(() => (diffView ? { nodes: diffView.nodeStatus, edges: diffView.edgeStatus } : null), [diffView])
  const names = useMemo(
    () => (input ? (input.uploaded === 'after' ? { before: currentName, after: input.name } : { before: input.name, after: currentName }) : null),
    [input, currentName],
  )

  const exit = useCallback(() => {
    setInput(null)
    setOnlyChanges(false)
  }, [])
  const swap = useCallback(() => setInput((i) => (i ? { ...i, uploaded: i.uploaded === 'after' ? 'before' : 'after' } : i)), [])

  return { diff, view: diffView?.view ?? null, diagram, names, onlyChanges, setOnlyChanges, start: setInput, exit, swap }
}
