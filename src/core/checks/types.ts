import type { Format, Project } from '../model/build'

export type Severity = 'high' | 'medium' | 'low'

/** one problem found in the uploaded code, attached to a graph node */
export interface Finding {
  /** unique per finding (rule + node + line) */
  id: string
  ruleId: string
  severity: Severity
  nodeId: string
  title: string
  /** plain-English explanation of the risk */
  why: string
  /** concrete change: a snippet or one sentence */
  fix: string
  file: string
  line?: number
}

/** rule metadata: the defaults every hit of the rule inherits */
export interface RuleMeta {
  id: string
  format: Format
  severity: Severity
  title: string
  why: string
  fix: string
}

/** what a rule's check returns; anything set here overrides the rule's defaults */
export interface Hit {
  nodeId: string
  line?: number
  file?: string
  severity?: Severity
  title?: string
  why?: string
  fix?: string
}

export interface Rule extends RuleMeta {
  check: (project: Project) => Hit[]
}

export const SEVERITIES: Severity[] = ['high', 'medium', 'low']
export const SEVERITY_RANK: Record<Severity, number> = { high: 0, medium: 1, low: 2 }
