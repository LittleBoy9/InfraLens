/**
 * Line ↔ node mapping for one source file, used by the viewer's code panel to make
 * lines clickable (code → diagram) and to draw gutter markers.
 */
import type { InfraNode, Project } from './build'

/** a run of consecutive lines owned by the same node (1-based, inclusive) */
export interface LineSegment {
  id: string
  start: number
  end: number
}

export interface LineMap {
  /** owner[line] = node id owning that 1-based line (index 0 unused), or null */
  owner: (string | null)[]
  /** owned runs in file order; adjacent runs always have different owners */
  segments: LineSegment[]
}

// on a tie (same span), the more "block-like" kind wins
const KIND_RANK: Record<InfraNode['kind'], number> = { resource: 0, module: 1, data: 2, provider: 3, variable: 4, output: 5, local: 6 }

/** split file content into lines the same way the adapters count them */
export const splitLines = (content: string) => content.replace(/\r\n?/g, '\n').split('\n')

/**
 * Which node owns each line of `path`. Every node defined in the file paints its
 * `line..endLine` range; where ranges overlap the innermost (shortest) one wins, and
 * nodes in `prefer` (e.g. visible in the current view) beat the rest, so a line maps
 * to something the user can see on the canvas whenever possible. Implicit nodes
 * (env vars, base images, the default network…) are not definitions and never own lines.
 */
export function buildLineMap(project: Pick<Project, 'nodes'>, path: string, lineCount: number, prefer?: Set<string>): LineMap {
  const owner: (string | null)[] = new Array(lineCount + 1).fill(null)
  const cands: InfraNode[] = []
  for (const n of project.nodes.values()) if (n.file === path && !n.implicit && n.line >= 1 && n.line <= lineCount) cands.push(n)
  const span = (n: InfraNode) => Math.max(n.line, n.endLine) - n.line
  const pref = (n: InfraNode) => (prefer && !prefer.has(n.id) ? 1 : 0)
  // paint worst first so better candidates overwrite
  cands.sort((a, b) => pref(b) - pref(a) || span(b) - span(a) || KIND_RANK[b.kind] - KIND_RANK[a.kind] || b.id.localeCompare(a.id))
  for (const n of cands) {
    const end = Math.min(lineCount, Math.max(n.line, n.endLine))
    for (let l = n.line; l <= end; l++) owner[l] = n.id
  }
  const segments: LineSegment[] = []
  for (let l = 1; l <= lineCount; l++) {
    const id = owner[l]
    if (!id) continue
    const last = segments[segments.length - 1]
    if (last && last.id === id && last.end === l - 1) last.end = l
    else segments.push({ id, start: l, end: l })
  }
  return { owner, segments }
}

/** index of the segment containing `line`, else -1 */
export function segmentAt(segments: LineSegment[], line: number): number {
  let lo = 0
  let hi = segments.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const s = segments[mid]
    if (line < s.start) hi = mid - 1
    else if (line > s.end) lo = mid + 1
    else return mid
  }
  return -1
}

/** first segment starting at or after `line` (segments.length if none) */
export function segmentFrom(segments: LineSegment[], line: number): number {
  let lo = 0
  let hi = segments.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (segments[mid].end < line) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** rows to render for a fixed-row-height virtual list (0-based, end exclusive) */
export function visibleRange(scrollTop: number, viewportHeight: number, rowHeight: number, rowCount: number, overscan = 20) {
  const first = Math.floor(Math.max(0, scrollTop) / rowHeight)
  const count = Math.ceil(Math.max(0, viewportHeight) / rowHeight) + 1
  return { start: Math.max(0, first - overscan), end: Math.min(rowCount, first + count + overscan) }
}
