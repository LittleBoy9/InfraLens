/**
 * Static best-practice / security hints. Pure, offline, no rule database:
 * every rule lives in this folder as data (id, severity, texts) plus a small
 * check. Rules only fire on values the code itself fixes: literals (and, for
 * Terraform, expressions that fold to a constant without any root variable —
 * see checks/terraform.ts). Inputs that can change at deploy time (`var.x`,
 * `${VAR}`, `$ARG`) are never flagged.
 */
import type { Project } from '../model/build'
import { TERRAFORM_RULES } from './terraform'
import { COMPOSE_RULES } from './compose'
import { DOCKERFILE_RULES } from './dockerfile'
import { KUBERNETES_RULES } from './kubernetes'
import { CLOUDFORMATION_RULES } from './cloudformation'
import { GITHUB_ACTIONS_RULES } from './githubActions'
import { SEVERITY_RANK, type Finding, type Rule, type Severity } from './types'

export type { Finding, Rule, Severity } from './types'
export { SEVERITIES, SEVERITY_RANK } from './types'

export const RULES: Rule[] = [...TERRAFORM_RULES, ...COMPOSE_RULES, ...DOCKERFILE_RULES, ...KUBERNETES_RULES, ...CLOUDFORMATION_RULES, ...GITHUB_ACTIONS_RULES]

export function runChecks(project: Project, rules: Rule[] = RULES): Finding[] {
  const out: Finding[] = []
  const seen = new Set<string>()
  for (const rule of rules) {
    if (!project.formats.includes(rule.format)) continue
    let hits
    try {
      hits = rule.check(project)
    } catch {
      continue // a rule tripping over odd input must never break the viewer
    }
    for (const h of hits) {
      const node = project.nodes.get(h.nodeId)
      if (!node) continue
      const id = `${rule.id}|${h.nodeId}|${h.line ?? ''}|${h.title ?? ''}`
      if (seen.has(id)) continue
      seen.add(id)
      // copies of one count / for_each block share their code: report a finding once, on the first copy
      if (node.instanceOf) {
        const once = `${rule.id}|${node.instanceOf}|${h.file ?? node.file}|${h.line ?? ''}|${h.title ?? ''}`
        if (seen.has(once)) continue
        seen.add(once)
      }
      out.push({
        id,
        ruleId: rule.id,
        severity: h.severity ?? rule.severity,
        nodeId: h.nodeId,
        title: h.title ?? rule.title,
        why: h.why ?? rule.why,
        fix: h.fix ?? rule.fix,
        file: h.file ?? node.file,
        line: h.line,
      })
    }
  }
  return out.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0))
}

export interface NodeIssues {
  count: number
  worst: Severity
}

/** per node: how many findings and the most severe one (for diagram badges) */
export function issuesByNode(findings: Finding[]): Map<string, NodeIssues> {
  const m = new Map<string, NodeIssues>()
  for (const f of findings) {
    const cur = m.get(f.nodeId)
    if (!cur) m.set(f.nodeId, { count: 1, worst: f.severity })
    else {
      cur.count++
      if (SEVERITY_RANK[f.severity] < SEVERITY_RANK[cur.worst]) cur.worst = f.severity
    }
  }
  return m
}

export function countBySeverity(findings: Finding[]): Record<Severity, number> {
  const c: Record<Severity, number> = { high: 0, medium: 0, low: 0 }
  for (const f of findings) c[f.severity]++
  return c
}
