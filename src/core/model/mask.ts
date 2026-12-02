/**
 * Hide secret values in a source snippet before it is shown (e.g. Kubernetes
 * Secret `data:` entries). Keys stay visible so the snippet still makes sense.
 */

export const MASK = '••••'

/** `key: value` → `key: ••••`; a value-only line (block scalar, flow item) → `••••` */
export function maskLine(line: string): string {
  const kv = /^(\s*(?:-\s+)?(?:"[^"]*"|'[^']*'|[^\s:#'"][^:#]*?)\s*:)(?:\s+|$)(.*)$/.exec(line)
  if (kv) return kv[2].trim() && !/^[|>][-+]?\d*\s*(#.*)?$/.test(kv[2].trim()) ? `${kv[1]} ${MASK}` : line
  return line.replace(/\S.*$/, MASK)
}

/** mask the given 1-based file lines inside a snippet that starts at `startLine` */
export function maskSnippet(code: string, startLine: number, lines: readonly number[] | undefined): string {
  if (!lines?.length) return code
  const hide = new Set(lines)
  return code
    .split('\n')
    .map((l, i) => (hide.has(startLine + i) ? maskLine(l) : l))
    .join('\n')
}
