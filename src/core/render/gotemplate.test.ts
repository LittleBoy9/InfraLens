import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { Engine, parseTemplate, semverCompare, sprintf, TemplateError } from './gotemplate'
import { sha256 } from './common'

/** render `src` with `data`; extra defines can come from `lib` */
function run(src: string, data: unknown = {}, lib = ''): string {
  const defines = new Map()
  if (lib) for (const [k, v] of parseTemplate(lib, '_helpers.tpl').defines) defines.set(k, v)
  const t = parseTemplate(src, 't.yaml')
  for (const [k, v] of t.defines) defines.set(k, v)
  return new Engine({ defines }).render(t, data)
}
function fails(src: string, data: unknown = {}): TemplateError {
  try {
    run(src, data)
  } catch (e) {
    if (e instanceof TemplateError) return e
    throw e
  }
  throw new Error('expected a TemplateError')
}

const V = { Values: { name: 'web', port: 8080, on: true, off: false, list: ['a', 'b'], map: { b: 2, a: 1 }, empty: {}, nested: { deep: { x: 'y' } }, str: '  Hi there  ' } }

describe('Go templates: syntax', () => {
  it('prints fields, $ and literals', () => {
    expect(run('name: {{ .Values.name }} port={{ $.Values.port }} {{ "q" }} {{ 1.5 }} {{ true }} {{ `raw\\n` }}', V)).toBe('name: web port=8080 q 1.5 true raw\\n')
    expect(run('[{{ .Values.missing }}] [{{ .Values.missing.deeper }}]', V)).toBe('[] []')
  })

  it('trim markers and comments', () => {
    expect(run('a  \n  {{- "b" -}}  \n  c', V)).toBe('abc')
    expect(run('a {{/* gone */}} b {{- /* trimmed */ -}} c', V)).toBe('a  bc')
    // `{{-3}}` is the number -3, not a trim marker
    expect(run('x{{-3}}', V)).toBe('x-3')
  })

  it('variables: declare, assign, scope ends at {{end}}', () => {
    expect(run('{{ $x := 1 }}{{ if true }}{{ $x = 2 }}{{ $y := 3 }}{{ end }}{{ $x }}', V)).toBe('2')
    expect(fails('{{ if true }}{{ $y := 3 }}{{ end }}{{ $y }}').message).toMatch(/undefined variable: \$y/)
  })

  it('pipelines, parentheses and field chains on results', () => {
    expect(run('{{ .Values.name | upper | printf "%s!" }}', V)).toBe('WEB!')
    expect(run('{{ (dict "a" (dict "b" "c")).a.b }}', V)).toBe('c')
    expect(run('{{ printf "%s-%d" (upper .Values.name) (add 1 2) }}', V)).toBe('WEB-3')
  })

  it('if / else if / else, with Go truthiness', () => {
    const t = '{{ if .Values.off }}A{{ else if .Values.empty }}B{{ else if .Values.list }}C{{ else }}D{{ end }}'
    expect(run(t, V)).toBe('C')
    expect(run('{{ if 0 }}y{{ else }}n{{ end }}{{ if "" }}y{{ else }}n{{ end }}{{ if .Values.map }}y{{ end }}', V)).toBe('nny')
  })

  it('with / else with changes dot', () => {
    expect(run('{{ with .Values.nested.deep }}{{ .x }}{{ end }}', V)).toBe('y')
    expect(run('{{ with .Values.missing }}A{{ else with .Values.name }}{{ . }}{{ end }}', V)).toBe('web')
    expect(run('{{ with $d := .Values.nested }}{{ $d.deep.x }}{{ end }}', V)).toBe('y')
  })

  it('range over lists, maps (key order), ints, with else / break / continue', () => {
    expect(run('{{ range .Values.list }}[{{ . }}]{{ end }}', V)).toBe('[a][b]')
    expect(run('{{ range $i, $v := .Values.list }}{{ $i }}={{ $v }};{{ end }}', V)).toBe('0=a;1=b;')
    expect(run('{{ range $k, $v := .Values.map }}{{ $k }}:{{ $v }} {{ end }}', V)).toBe('a:1 b:2 ')
    expect(run('{{ range $v := .Values.list }}{{ $v }}{{ end }}', V)).toBe('ab')
    expect(run('{{ range 3 }}{{ . }}{{ end }}', V)).toBe('012')
    expect(run('{{ range .Values.empty }}x{{ else }}none{{ end }}', V)).toBe('none')
    expect(run('{{ range until 5 }}{{ if eq . 1 }}{{ continue }}{{ end }}{{ if eq . 3 }}{{ break }}{{ end }}{{ . }}{{ end }}', V)).toBe('02')
    // $ still reaches the root inside range
    expect(run('{{ range .Values.list }}{{ $.Values.name }}{{ end }}', V)).toBe('webweb')
  })

  it('define / template / include / block', () => {
    const lib = '{{- define "x.name" -}}{{ .Values.name }}-app{{- end }}{{ define "x.wrap" }}<{{ . }}>{{ end }}'
    expect(run('{{ include "x.name" . }} {{ template "x.wrap" "t" }} {{ include "x.wrap" (include "x.name" .) | upper }}', V, lib)).toBe('web-app <t> <WEB-APP>')
    expect(run('{{ block "b" . }}default {{ .Values.name }}{{ end }}', V)).toBe('default web')
  })

  it('methods on data: .Capabilities.APIVersions.Has', () => {
    const caps = { APIVersions: {} as Record<string, unknown> }
    Object.defineProperty(caps.APIVersions, 'Has', { value: (v: unknown) => v === 'apps/v1', enumerable: false })
    expect(run('{{ .APIVersions.Has "apps/v1" }} {{ .APIVersions.Has "x/v9" }} {{ if .APIVersions.Has "apps/v1" }}ok{{ end }}', caps)).toBe('true false ok')
  })

  it('never reaches the prototype', () => {
    expect(run('[{{ .Values.constructor }}][{{ .Values.toString }}]', V)).toBe('[][]')
  })
})

describe('Go templates: errors name the file and line', () => {
  it('unknown functions', () => {
    const e = fails('a: 1\nb: {{ frobnicate .Values.name }}\n', V)
    expect(e).toMatchObject({ file: 't.yaml', line: 2 })
    expect(e.message).toMatch(/function "frobnicate" not defined/)
  })

  it('parse errors', () => {
    expect(() => parseTemplate('{{ if .x }}\nno end\n', 't.yaml')).toThrow(/has no \{\{end\}\}/)
    expect(() => parseTemplate('{{ end }}', 't.yaml')).toThrow(/unexpected \{\{end\}\}/)
    expect(() => parseTemplate('a\n{{ .x ', 't.yaml')).toThrow(/unclosed action/)
    expect(() => parseTemplate('{{ else }}', 't.yaml')).toThrow(/unexpected \{\{else\}\}/)
    expect(() => parseTemplate('{{ break }}', 't.yaml')).toThrow(/outside \{\{range\}\}/)
    expect(() => parseTemplate('{{ "a" | }}', 't.yaml')).toThrow(/missing command/)
    try {
      parseTemplate('x\ny\n{{ (( }}', 'f.yaml')
    } catch (e) {
      expect(e).toMatchObject({ file: 'f.yaml', line: 3 })
    }
  })

  it('missing defines, recursion and required / fail', () => {
    expect(fails('{{ include "nope" . }}').message).toMatch(/no template "nope"/)
    expect(fails('{{ define "r" }}{{ include "r" . }}{{ end }}{{ include "r" . }}').message).toMatch(/too much nesting/)
    expect(fails('{{ required "image.tag is required" .Values.missing }}', V).message).toBe('image.tag is required')
    expect(run('{{ required "x" .Values.port }}', V)).toBe('8080')
    expect(fails('{{ fail "nope" }}').message).toBe('nope')
    expect(fails('{{ lt "a" 1 }}').message).toMatch(/error calling lt: incompatible types/)
  })
})

describe('Sprig / Helm functions', () => {
  const cases: [string, string][] = [
    ['{{ default "x" .Values.missing }} {{ .Values.name | default "x" }} {{ default 3 0 }}', 'x web 3'],
    ['{{ quote .Values.port }} {{ squote "a" }} {{ quote .Values.missing }}|', '"8080" \'a\' |'],
    ['{{ upper "a" }}{{ lower "B" }} {{ title "hello world" }} [{{ trim .Values.str }}]', 'Ab Hello World [Hi there]'],
    ['{{ trimSuffix "-" "a-" }} {{ trimPrefix "v" "v1" }} {{ trimAll "$" "$5$" }} {{ replace "." "-" "a.b.c" }}', 'a 1 5 a-b-c'],
    ['{{ printf "%s:%d:%v:%q:%05.1f:%t:%x" "a" 7 .Values.list "q" 3.14159 true 255 }}', 'a:7:[a b]:"q":003.1:true:ff'],
    ['{{ toYaml .Values.map }}', 'a: 1\nb: 2'],
    ['{{ toJson .Values.map }} {{ toPrettyJson (list 1) }}', '{"a":1,"b":2} [\n  1\n]'],
    ['{{ (fromYaml "a: [1, 2]").a }} {{ (fromJson "{\\"k\\": 1}").k }}', '[1 2] 1'],
    ['x:{{ "a\\nb" | indent 2 }}|{{ "a\\nb" | nindent 2 }}', 'x:  a\n  b|\n  a\n  b'],
    ['{{ empty "" }} {{ empty 0 }} {{ empty .Values.list }} {{ empty .Values.empty }}', 'true true false true'],
    ['{{ eq 1 1 }} {{ eq "a" "b" "a" }} {{ ne 1 2 }} {{ lt 1 2 }} {{ gt "b" "a" }} {{ le 2 2 }} {{ ge 1 2 }}', 'true true true true true true false'],
    ['{{ and 1 "" 3 }}|{{ or 0 "" "z" }}|{{ not 0 }}|{{ and .Values.missing .Values.missing.x }}', '|z|true|'],
    ['{{ list 1 "a" }} {{ len (list 1 2 3) }} {{ len "héllo" }} {{ len .Values.map }}', '[1 a] 3 6 2'],
    ['{{ $d := dict "a" 1 }}{{ $_ := set $d "b" 2 }}{{ get $d "b" }} {{ hasKey $d "a" }} {{ keys $d | sortAlpha }} {{ get $d "zz" }}|', '2 true [a b] |'],
    ['{{ $m := merge (dict "a" 1 "n" (dict "x" 1)) (dict "a" 2 "b" 3 "n" (dict "y" 2)) }}{{ toJson $m }}', '{"a":1,"b":3,"n":{"x":1,"y":2}}'],
    ['{{ toJson (mergeOverwrite (dict "a" 1) (dict "a" 2)) }}', '{"a":2}'],
    ['{{ contains "ell" "hello" }} {{ hasPrefix "he" "hello" }} {{ hasSuffix "lo" "hello" }}', 'true true true'],
    ['{{ b64enc "héllo" }} {{ b64dec "aMOpbGxv" }}', 'aMOpbGxv héllo'],
    ['{{ trunc 3 "abcdef" }} {{ trunc -2 "abcdef" }} {{ int "42" }} {{ int 3.9 }} {{ toString 5 }} {{ float64 "1.5" }}', 'abc ef 42 3 5 1.5'],
    ['{{ add 1 2 3 }} {{ sub 5 2 }} {{ mul 2 3 }} {{ div 7 2 }} {{ mod 7 2 }} {{ max 1 5 3 }} {{ min 4 2 }} {{ add1 1 }}', '6 3 6 3 1 5 2 2'],
    ['{{ join "," (list "a" "b") }} {{ splitList "," "a,b" }} {{ (split "," "a,b")._1 }} {{ first .Values.list }} {{ last .Values.list }}', 'a,b [a b] b a b'],
    ['{{ has "a" .Values.list }} {{ without .Values.list "a" }} {{ uniq (list 1 1 2) }} {{ compact (list "" "a") }} {{ append .Values.list "c" }}', 'true [b] [1 2] [a] [a b c]'],
    ['{{ coalesce "" .Values.missing "x" }} {{ ternary "y" "n" true }} {{ kindOf .Values.map }} {{ kindIs "slice" .Values.list }} {{ typeOf "s" }}', 'x y map true string'],
    ['{{ index .Values.list 1 }} {{ index .Values.nested "deep" "x" }} {{ dig "nested" "deep" "x" "d" .Values }} {{ dig "no" "d" .Values }}', 'b y y d'],
    ['{{ regexMatch "^w" "web" }} {{ regexReplaceAll "(a)(b)" "abab" "${2}$1" }} {{ regexFind "[0-9]+" "v12x" }}', 'true baba 12'],
    ['{{ semverCompare ">=1.19-0" "v1.31.0" }} {{ semverCompare "<1.19" "1.31.0" }} {{ semverCompare "^1.2" "1.9.0" }} {{ semverCompare "~1.2.0" "1.3.0" }}', 'true false true false'],
    ['{{ lookup "v1" "Secret" "ns" "x" }}|{{ len (lookup "v1" "Secret" "ns" "x") }}', 'map[]|0'],
    ['{{ tpl "{{ .Values.name }}-x" . }}', 'web-x'],
    ['{{ snakecase "FooBar" }} {{ kebabcase "fooBar" }} {{ camelcase "foo_bar" }} {{ repeat 2 "ab" }} {{ nospace "a b" }} {{ cat "a" 1 }}', 'foo_bar foo-bar FooBar abab ab a 1'],
    ['{{ randAlphaNum 8 | len }} {{ uuidv4 | len }}', '8 36'],
    ['{{ pluck "a" (dict "a" 1) (dict "b" 2) }} {{ toJson (pick (dict "a" 1 "b" 2) "a") }} {{ toJson (omit (dict "a" 1 "b" 2) "a") }}', '[1] {"a":1} {"b":2}'],
  ]
  it.each(cases)('%s', (src, want) => expect(run(src, V)).toBe(want))

  it('sha256sum matches a real SHA-256', () => {
    for (const s of ['', 'abc', 'héllo wörld', 'x'.repeat(1000)]) expect(sha256(s)).toBe(createHash('sha256').update(s).digest('hex'))
    expect(run('{{ sha256sum "abc" }}')).toBe(createHash('sha256').update('abc').digest('hex'))
  })

  it('printf corner cases', () => {
    expect(sprintf('%s %s', ['a'])).toBe('a %!s(MISSING)')
    expect(sprintf('100%%', [])).toBe('100%')
    expect(sprintf('%-4s|%4s|%v', ['a', 'b', null])).toBe('a   |   b|<nil>')
  })

  it('semverCompare rejects nonsense', () => {
    expect(() => semverCompare('>=1', 'banana')).toThrow(/invalid semantic version/)
  })
})
