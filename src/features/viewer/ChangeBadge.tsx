import { ACTION_LABEL, ACTION_TONE, type ChangeAction } from '../../core/model/change'

/** planned action as a word; colour (ok / warn / danger) only reinforces the label */
export function ChangeBadge({ action, title }: { action: ChangeAction; title?: string }) {
  return (
    <span className={`nbadge chg chg-${ACTION_TONE[action]}`} title={title ?? `Planned: ${ACTION_LABEL[action]}`}>
      {ACTION_LABEL[action]}
    </span>
  )
}
