/**
 * Planned changes (from a Terraform/OpenTofu plan JSON): the action per
 * resource instance, the attribute diff, and the "Plan: X to add …" summary.
 */
import type { InfraNode } from './build'

export type ChangeAction = 'create' | 'update' | 'replace' | 'delete' | 'read' | 'no-op' | 'forget'

export interface AttrChange {
  name: string
  /** display string, already masked; undefined = attribute absent on that side (create / delete) */
  before?: string
  after?: string
  /** some part of the value is sensitive (masked in before/after) */
  sensitive: boolean
  /** some part of the new value is only known after apply */
  unknown: boolean
  /** Terraform reports this attribute as the reason for a replacement */
  forcesReplacement: boolean
}

export interface PlannedChange {
  action: ChangeAction
  /** changed attributes (all attributes for create / delete) */
  attrs: AttrChange[]
  /** plain-English reason (action_reason, moved, imported …) */
  reasons: string[]
}

/** words shown on badges: colour is never the only signal */
export const ACTION_LABEL: Record<ChangeAction, string> = {
  create: 'create',
  update: 'update',
  replace: 'replace',
  delete: 'delete',
  read: 'read',
  'no-op': 'no change',
  forget: 'forget',
}

/** semantic tone: ok = create, warn = update / replace, danger = delete */
export const ACTION_TONE: Record<ChangeAction, 'ok' | 'warn' | 'danger' | 'neutral'> = {
  create: 'ok',
  update: 'warn',
  replace: 'warn',
  delete: 'danger',
  read: 'neutral',
  'no-op': 'neutral',
  forget: 'neutral',
}

/** `change.actions` from the plan → one action */
export function actionFromList(actions: unknown): ChangeAction | undefined {
  if (!Array.isArray(actions)) return undefined
  const a = actions.filter((x): x is string => typeof x === 'string')
  if (a.length === 2 && a.includes('delete') && a.includes('create')) return 'replace'
  if (a.length !== 1) return undefined
  const x = a[0]
  return x === 'create' || x === 'update' || x === 'delete' || x === 'read' || x === 'no-op' || x === 'forget' ? x : undefined
}

/** actions that remove the object (ordered in reverse dependency order) */
export const isRemoval = (a?: ChangeAction) => a === 'delete' || a === 'forget'

export interface PlanSummary {
  /** Terraform's own counting: a replacement is one add and one destroy */
  add: number
  change: number
  destroy: number
  replace: number
  forget: number
  read: number
  unchanged: number
}

/** null when no node carries a planned change (e.g. a state snapshot) */
export function planSummary(nodes: Iterable<InfraNode>): PlanSummary | null {
  const s: PlanSummary = { add: 0, change: 0, destroy: 0, replace: 0, forget: 0, read: 0, unchanged: 0 }
  let any = false
  for (const n of nodes) {
    const a = n.change?.action
    if (!a) continue
    any = true
    if (a === 'read') s.read++
    // like the CLI, the headline counts managed resources only
    else if (n.kind !== 'resource') continue
    else if (a === 'create') s.add++
    else if (a === 'update') s.change++
    else if (a === 'delete') s.destroy++
    else if (a === 'forget') s.forget++
    else if (a === 'replace') {
      s.replace++
      s.add++
      s.destroy++
    } else s.unchanged++
  }
  return any ? s : null
}

/** "Plan: 3 to add, 1 to change, 2 to destroy." like the CLI */
export function planSummaryText(s: PlanSummary): string {
  if (!s.add && !s.change && !s.destroy && !s.forget) return 'No changes. Your infrastructure matches the configuration.'
  return `Plan: ${s.add} to add, ${s.change} to change, ${s.destroy} to destroy${s.forget ? `, ${s.forget} to forget` : ''}.`
}
