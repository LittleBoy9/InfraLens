import { useMemo } from 'react'

const KEYWORDS = /^(resource|data|module|variable|output|locals|provider|terraform|dynamic|lifecycle|for_each|count|depends_on|for|in|if|true|false|null)$/

type Tok = { t: string; c?: string }

export type Lang = 'hcl' | 'yaml' | 'dockerfile' | 'text'

/** split strings into literal text and ${VAR} / $VAR references */
function withRefs(text: string, cls: string): Tok[] {
  return text.split(/(\$\{[^}]*\}|\$[A-Za-z_]\w*)/).filter(Boolean).map((p) => ({ t: p, c: p.startsWith('$') ? 'tk-ref' : cls }))
}

function highlightYaml(line: string): Tok[] {
  const m = /^(\s*)(- )?([\w.\-/"']+)(:)(\s|$)(.*)$/.exec(line)
  const out: Tok[] = []
  let rest = line
  if (m && !line.trimStart().startsWith('#')) {
    out.push({ t: m[1] + (m[2] ?? '') }, { t: m[3], c: 'tk-kw' }, { t: m[4] + m[5] })
    rest = m[6]
  }
  const c = rest.search(/(^|\s)#/)
  const value = c >= 0 ? rest.slice(0, c) : rest
  if (/^\s*-?\s*(\d+(\.\d+)?|true|false|null)\s*$/.test(value)) out.push({ t: value, c: 'tk-num' })
  else out.push(...withRefs(value, 'tk-str'))
  if (c >= 0) out.push({ t: rest.slice(c), c: 'tk-com' })
  return out
}

function highlightDockerfile(line: string): Tok[] {
  if (line.trimStart().startsWith('#')) return [{ t: line, c: 'tk-com' }]
  const out: Tok[] = []
  const m = /^(\s*)([A-Za-z]+)(\s|$)(.*)$/.exec(line)
  let rest = line
  if (m && /^(FROM|RUN|CMD|LABEL|EXPOSE|ENV|ADD|COPY|ENTRYPOINT|VOLUME|USER|WORKDIR|ARG|ONBUILD|STOPSIGNAL|HEALTHCHECK|SHELL|MAINTAINER)$/i.test(m[2])) {
    out.push({ t: m[1] }, { t: m[2], c: 'tk-kw' }, { t: m[3] })
    rest = m[4]
  }
  for (const part of rest.split(/(--[\w-]+(?:=\S+)?|\s[Aa][Ss]\s|"(?:[^"\\]|\\.)*")/)) {
    if (!part) continue
    if (part.startsWith('--')) out.push({ t: part, c: 'tk-fn' })
    else if (/^\s[Aa][Ss]\s$/.test(part)) out.push({ t: part, c: 'tk-kw' })
    else if (part.startsWith('"')) out.push(...withRefs(part, 'tk-str'))
    else out.push(...withRefs(part, ''))
  }
  return out
}

function highlightLine(line: string, lang: Lang = 'hcl'): Tok[] {
  if (lang === 'yaml') return highlightYaml(line)
  if (lang === 'dockerfile') return highlightDockerfile(line)
  if (lang === 'text') return [{ t: line }]
  const out: Tok[] = []
  const re = /(#.*$|\/\/.*$)|("(?:[^"\\]|\\.)*"?)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_][\w-]*(?:\.[A-Za-z_*][\w-]*)*)|(\s+)|([^\sA-Za-z_\d"#]+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(line))) {
    if (m[1]) out.push({ t: m[1], c: 'tk-com' })
    else if (m[2]) {
      // split interpolations
      const parts = m[2].split(/(\$\{[^}]*\})/)
      for (const p of parts) if (p) out.push({ t: p, c: p.startsWith('${') ? 'tk-ref' : 'tk-str' })
    } else if (m[3]) out.push({ t: m[3], c: 'tk-num' })
    else if (m[4]) {
      const w = m[4]
      const after = line.slice(re.lastIndex).trimStart()
      if (KEYWORDS.test(w)) out.push({ t: w, c: 'tk-kw' })
      else if (w.includes('.')) out.push({ t: w, c: 'tk-ref' })
      else if (after.startsWith('(')) out.push({ t: w, c: 'tk-fn' })
      else if (/^\s*=(?!=)/.test(line.slice(re.lastIndex)) || after.startsWith('{')) out.push({ t: w, c: 'tk-attr' })
      else out.push({ t: w })
    } else out.push({ t: m[0] })
  }
  return out
}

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
