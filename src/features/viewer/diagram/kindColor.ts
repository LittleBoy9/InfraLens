import { CATEGORIES } from '../../../core/model/catalog'
import type { InfraNode } from '../../../core/model/build'

/** Category colour token for a node (sidebar dots, minimap, node accents). */
export function kindColor(n: InfraNode): string {
  switch (n.kind) {
    case 'variable':
      return 'var(--c-variable)'
    case 'local':
      return 'var(--c-local)'
    case 'output':
      return 'var(--c-output)'
    case 'provider':
      return 'var(--c-provider)'
    case 'module':
      return 'var(--c-module)'
    case 'data':
      return 'var(--c-data)'
    default:
      return CATEGORIES[n.category].color
  }
}
