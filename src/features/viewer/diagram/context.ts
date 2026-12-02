import { createContext, useContext } from 'react'
import type { Project } from '../../../core/model/build'
import type { ViewMode } from '../../../core/model/view'
import type { Direction } from '../../../core/model/layout'
import type { DiffStatus, EdgeDiffStatus } from '../../../core/model/diff'
import type { NodeIssues } from '../../../core/checks'

export type SimStatus = 'pending' | 'active' | 'done'

export interface SimState {
  kind: 'apply' | 'destroy'
  status: Map<string, SimStatus>
}

/** compare mode: status per node id / view edge id (edges absent = in both versions) */
export interface DiagramDiff {
  nodes: Map<string, DiffStatus>
  edges: Map<string, EdgeDiffStatus>
}

export interface DiagramCtx {
  project: Project
  mode: ViewMode
  direction: Direction
  selected: string | null
  /** nodes to emphasise (others dim) */
  focus: Set<string> | null
  sim: SimState | null
  searchHits: Set<string> | null
  showAllLabels: boolean
  diff: DiagramDiff | null
  /** static-check findings per node (badges) */
  issues: Map<string, NodeIssues>
  /** user prefers reduced motion: no SMIL packets, no animated camera */
  reducedMotion: boolean
}

export const DiagramContext = createContext<DiagramCtx | null>(null)

export function useDiagram() {
  const c = useContext(DiagramContext)
  if (!c) throw new Error('DiagramContext missing')
  return c
}
