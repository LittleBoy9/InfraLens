import { useMemo } from 'react'
import { highlightLine, type Lang } from './highlight'

export type { Lang }

export function CodeView({ code, startLine = 1, highlight, lang = 'hcl' }: { code: string; startLine?: number; highlight?: Set<number>; lang?: Lang }) {
  const lines = useMemo(() => code.split('\n').map((l) => highlightLine(l, lang)), [code, lang])
  return (
    <pre className="code">
      {lines.map((toks, i) => (
        <div key={i} className={'code-line' + (highlight?.has(startLine + i) ? ' hl' : '')}>
          <span className="code-ln">{startLine + i}</span>
          <span className="code-src">
            {toks.map((t, j) => (
              <span key={j} className={t.c || undefined}>
                {t.t}
              </span>
            ))}
            {toks.length === 0 ? ' ' : null}
          </span>
        </div>
      ))}
    </pre>
  )
}
