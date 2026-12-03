import { describe, expect, it } from 'vitest'
import { evaluate, evaluateDetailed, type EvalScope } from './eval'
import { parseExpr } from './expr'
import { OPAQUE, SENSITIVE, UNKNOWN, Unknown, hclLiteral, instanceKey, isKnown, mkMap, showValue, type Value } from './value'

const vars: Record<string, Value> = {
  region: 'eu-west-1',
  n: 3,
  cidr: '10.0.0.0/16',
  names: ['a', 'b', 'c'],
  tags: mkMap([
    ['Env', 'prod'],
    ['Team', 'web'],
  ]),
  on: true,
  secret: SENSITIVE,
  nothing: null,
}

const scope = (extra: Record<string, Record<string, Value> | Value> = {}): EvalScope => ({
  ref(root, attr) {
    const ns: Record<string, Record<string, Value> | Value> = { var: vars, ...extra }
    if (root === 'aws_instance' || root === 'data') return UNKNOWN
    if (!Object.hasOwn(ns, root)) return undefined
    const v = ns[root]
    if (attr === undefined) return v as Value
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Unknown)) return Object.hasOwn(v, attr) ? (v as Record<string, Value>)[attr] : undefined
    return undefined
  },
})

const ev = (src: string, extra?: Record<string, Record<string, Value> | Value>) => evaluate(src, scope(extra))
const show = (src: string, extra?: Record<string, Record<string, Value> | Value>) => showValue(ev(src, extra), 400)

describe('literals and templates', () => {
  it('numbers, bools, null, strings and escapes', () => {
    expect(ev('42')).toBe(42)
    expect(ev('-1.5')).toBe(-1.5)
    expect(ev('1e3')).toBe(1000)
    expect(ev('true')).toBe(true)
    expect(ev('null')).toBe(null)
    expect(ev('"a\\nb\\t\\"q\\" \\u00e9"')).toBe('a\nb\t"q" é')
    expect(ev('"$${literal} %%{x}"')).toBe('${literal} %{x}')
  })

  it('interpolation converts primitives; a lone ${} keeps its type', () => {
    expect(ev('"${var.region}-${var.n}-${var.on}"')).toBe('eu-west-1-3-true')
    expect(ev('"${var.n}"')).toBe(3)
    expect(ev('"${var.names}"')).toEqual(['a', 'b', 'c'])
    expect(ev('"x-${var.nothing}"')).toBeInstanceOf(Unknown) // null in a template is an error
  })

  it('%{ if } and %{ for } directives with strip markers', () => {
    expect(ev('"%{ if var.on }yes%{ else }no%{ endif }"')).toBe('yes')
    expect(ev('"%{ if !var.on }yes%{ else }no%{ endif }"')).toBe('no')
    expect(ev('"%{ for n in var.names }${n};%{ endfor }"')).toBe('a;b;c;')
    expect(ev('"%{ for i, n in var.names }${i}=${n} %{ endfor }"')).toBe('0=a 1=b 2=c ')
    expect(ev('"a   %{~ if true ~}   b   %{~ endif ~}   c"')).toBe('abc')
  })

  it('heredocs, including indented <<- and interpolation', () => {
    expect(ev('<<EOT\nhello ${var.region}\nEOT')).toBe('hello eu-west-1\n')
    expect(ev('<<-EOT\n    a\n      b\n    EOT')).toBe('a\n  b\n')
    expect(ev('<<-EOT\n  %{ for n in var.names ~}\n  - ${n}\n  %{ endfor ~}\n  EOT')).toBe('- a\n- b\n- c\n')
  })
})

describe('collections and access', () => {
  it('tuples, objects, index, attribute and legacy .0 access', () => {
    expect(ev('[1, "two", [3]]')).toEqual([1, 'two', [3]])
    expect(show('{ a = 1, "b-c" = 2, (var.region) = 3 }')).toBe('{ a = 1, b-c = 2, eu-west-1 = 3 }')
    expect(ev('{\n  a = 1\n  b = 2\n}.b')).toBe(2)
    expect(ev('var.names[1]')).toBe('b')
    expect(ev('var.names.0')).toBe('a')
    expect(ev('var.tags["Env"]')).toBe('prod')
    expect(ev('var.tags.Team')).toBe('web')
    expect(ev('var.names[5]')).toBeInstanceOf(Unknown) // out of range: error → unknown
    expect(ev('var.tags.missing')).toBeInstanceOf(Unknown)
  })

  it('splat [*] and .* over lists, single values and null', () => {
    const objs: Value = [mkMap([['id', 'x']]), mkMap([['id', 'y']])]
    expect(ev('local.objs[*].id', { local: { objs } })).toEqual(['x', 'y'])
    expect(ev('local.objs.*.id', { local: { objs } })).toEqual(['x', 'y'])
    expect(ev('local.one[*].id', { local: { one: mkMap([['id', 'z']]) } })).toEqual(['z'])
    expect(ev('var.nothing[*]')).toEqual([])
    expect(ev('length(aws_instance.web[*].id)')).toBeInstanceOf(Unknown)
  })

  it('for expressions: list, map, with if, grouping', () => {
    expect(ev('[for n in var.names : upper(n)]')).toEqual(['A', 'B', 'C'])
    expect(ev('[for i, n in var.names : "${i}${n}" if i != 1]')).toEqual(['0a', '2c'])
    expect(show('{ for k, v in var.tags : lower(k) => v }')).toBe('{ env = "prod", team = "web" }')
    expect(show('{ for n in ["a", "b", "a"] : n => n... }')).toBe('{ a = ["a", "a"], b = ["b"] }')
    expect(ev('{ for n in ["a", "a"] : n => n }')).toBeInstanceOf(Unknown) // duplicate key
    expect(ev('[for k, v in var.tags : k]')).toEqual(['Env', 'Team'])
  })
})

describe('operators', () => {
  it('arithmetic, comparison, logic and precedence', () => {
    expect(ev('1 + 2 * 3')).toBe(7)
    expect(ev('(1 + 2) * 3')).toBe(9)
    expect(ev('10 / 4')).toBe(2.5)
    expect(ev('10 % 4')).toBe(2)
    expect(ev('-var.n + 1')).toBe(-2)
    expect(ev('"5" + 1')).toBe(6)
    expect(ev('var.n > 2 && var.n <= 3')).toBe(true)
    expect(ev('1 == 1 && "a" != "b" || false')).toBe(true)
    expect(ev('!var.on')).toBe(false)
    expect(ev('[1, 2] == [1, 2]')).toBe(true)
    expect(ev('1 == "1"')).toBe(false)
    expect(ev('1 / 0')).toBeInstanceOf(Unknown)
  })

  it('conditionals pick one branch; unknown conditions stay unknown', () => {
    expect(ev('var.on ? "a" : "b"')).toBe('a')
    expect(ev('var.n > 5 ? "big" : var.n > 2 ? "mid" : "small"')).toBe('mid')
    expect(ev('aws_instance.x.id == "" ? 1 : 2')).toBeInstanceOf(Unknown)
    expect(ev('var.on ? 1 : aws_instance.x.id')).toBe(1)
  })

  it('logical operators short-circuit around unknowns', () => {
    expect(ev('false && aws_instance.x.ok')).toBe(false)
    expect(ev('true || aws_instance.x.ok')).toBe(true)
    expect(ev('aws_instance.x.ok || true')).toBe(true)
    expect(ev('aws_instance.x.ok && true')).toBeInstanceOf(Unknown)
  })
})

describe('names', () => {
  it('count, each, path, terraform.workspace come from the scope', () => {
    const extra = { count: { index: 1 }, each: { key: 'a', value: mkMap([['cidr', '10.0.1.0/24']]) }, path: { module: '.' }, terraform: { workspace: 'default' } }
    expect(ev('"web-${count.index}"', extra)).toBe('web-1')
    expect(ev('each.value.cidr', extra)).toBe('10.0.1.0/24')
    expect(ev('"${path.module}/x"', extra)).toBe('./x')
    expect(ev('terraform.workspace', extra)).toBe('default')
  })

  it('unknown names are not evaluated; resources and data sources are known after apply', () => {
    expect(ev('var.missing')).toBe(OPAQUE)
    expect(ev('nope.x')).toBe(OPAQUE)
    expect(ev('aws_instance.web.id')).toBe(UNKNOWN)
    expect(ev('data.aws_ami.x.id')).toBe(UNKNOWN)
  })
})

describe('unknown and sensitive propagation', () => {
  it('propagates through operators, templates and functions', () => {
    expect(ev('"${aws_instance.x.id}-a"')).toBe(UNKNOWN)
    expect(ev('aws_instance.x.n + 1')).toBe(UNKNOWN)
    expect(ev('upper(aws_instance.x.id)')).toBe(UNKNOWN)
    expect(ev('join(",", [aws_instance.x.id, "b"])')).toBe(UNKNOWN)
    expect(ev('[for x in aws_instance.x.ids : x]')).toBe(UNKNOWN)
  })

  it('keeps partially known collections usable', () => {
    const v = ev('[aws_instance.x.id, "b"]')
    expect(isKnown(v)).toBe(false)
    expect(ev('length([aws_instance.x.id, "b"])')).toBe(2)
    expect(ev('["a", aws_instance.x.id][0]')).toBe('a')
    expect(showValue(v)).toBe('[(known after apply), "b"]')
  })

  it('the strongest unknown wins: sensitive > after apply > not evaluated', () => {
    expect(ev('"${file("x")}-${aws_instance.x.id}"')).toBe(UNKNOWN)
    expect(ev('"${file("x")}-${var.secret}"')).toBe(SENSITIVE)
    expect(ev('upper(file("x"))')).toBe(OPAQUE)
    expect(ev('nonsensitive(var.secret)')).toBe(OPAQUE)
  })

  it('sensitive wins and is never shown', () => {
    expect(ev('"pw=${var.secret}"')).toBe(SENSITIVE)
    expect(ev('upper(var.secret)')).toBe(SENSITIVE)
    expect(showValue(ev('{ a = var.secret }'))).toBe('{ a = (sensitive) }')
    expect(ev('sensitive("x")')).toBe(SENSITIVE)
  })
})

describe('functions', () => {
  const cases: [string, Value | string][] = [
    ['length("héllo")', 5],
    ['length(var.names)', 3],
    ['length(var.tags)', 2],
    ['lookup(var.tags, "Env", "x")', 'prod'],
    ['lookup(var.tags, "Nope", "x")', 'x'],
    ['element(var.names, 4)', 'b'],
    ['concat(["a"], ["b", "c"])', ['a', 'b', 'c']],
    ['keys(merge(var.tags, { Z = 1 }, null))', ['Env', 'Team', 'Z']],
    ['values({ b = 2, a = 1 })', [1, 2]],
    ['contains(var.names, "b")', true],
    ['contains(var.names, "z")', false],
    ['coalesce("", null, "x")', 'x'],
    ['compact(["a", "", null, "b"])', ['a', 'b']],
    ['distinct(["a", "b", "a"])', ['a', 'b']],
    ['flatten([["a"], [["b"]], "c"])', ['a', 'b', 'c']],
    ['join("-", ["a", "b"], ["c"])', 'a-b-c'],
    ['split(",", "a,b")', ['a', 'b']],
    ['format("%s-%03d-%.1f-%v-%q-%t-%%", "a", 7, 1.25, 2, "q", true)', 'a-007-1.3-2-"q"-true-%'],
    ['format("%-4s|%4s", "a", "b")', 'a   |   b'],
    ['lower("ABC")', 'abc'],
    ['upper("abc")', 'ABC'],
    ['replace("a-b-c", "-", "_")', 'a_b_c'],
    ['trimspace("  x \\n")', 'x'],
    ['substr("hello", 1, 3)', 'ell'],
    ['substr("hello", -3, -1)', 'llo'],
    ['min(3, 1, 2)', 1],
    ['max([4, 9]...)', 9],
    ['abs(-2)', 2],
    ['ceil(1.2)', 2],
    ['floor(1.8)', 1],
    ['range(3)', [0, 1, 2]],
    ['range(1, 7, 2)', [1, 3, 5]],
    ['range(3, 0)', [3, 2, 1]],
    ['toset(["b", "a", "b"])', ['a', 'b']],
    ['tolist(["a"])', ['a']],
    ['keys(tomap({ a = 1 }))', ['a']],
    ['tonumber("12")', 12],
    ['tostring(12)', '12'],
    ['jsonencode({ b = [1, "x"], a = null, h = "<p>" })', '{"a":null,"b":[1,"x"],"h":"\\u003cp\\u003e"}'],
    ['jsondecode("{\\"a\\": [1, true]}").a[1]', true],
    ['cidrsubnet("10.0.0.0/16", 8, 2)', '10.0.2.0/24'],
    ['cidrsubnet("10.1.2.3/16", 4, 15)', '10.1.240.0/20'],
    ['cidrsubnet("fd00::/48", 16, 1)', 'fd00:0:0:1::/64'],
    ['cidrhost("10.0.1.0/24", 5)', '10.0.1.5'],
    ['cidrhost("10.0.1.0/24", -2)', '10.0.1.254'],
    ['cidrnetmask("10.0.0.0/20")', '255.255.240.0'],
    ['try(var.tags.missing, "fallback")', 'fallback'],
    ['try(var.tags.Env, "fallback")', 'prod'],
    ['can(var.tags.missing)', false],
    ['can(var.tags.Env)', true],
    ['zipmap(["a", "b"], [1, 2]).b', 2],
    ['slice(var.names, 1, 3)', ['b', 'c']],
    ['sort(["b", "C", "a"])', ['C', 'a', 'b']],
    ['reverse([1, 2, 3])', [3, 2, 1]],
    ['startswith("terraform", "terra")', true],
    ['endswith("terraform", "form")', true],
    ['trimprefix("prod-web", "prod-")', 'web'],
    ['title("hello world")', 'Hello World'],
    ['one([])', null],
    ['sum([1, 2.5])', 3.5],
    ['index(var.names, "c")', 2],
    ['base64encode("hi")', 'aGk='],
  ]
  it.each(cases)('%s', (src, want) => {
    const r = evaluateDetailed(src, scope())
    expect(r.error).toBeUndefined()
    expect(r.value).toEqual(want)
  })

  it('errors and unsupported functions are unknown, never thrown', () => {
    for (const src of ['element([], 0)', 'lookup(var.tags, "x")', 'cidrsubnet("10.0.0.0/30", 8, 1)', 'file("x.txt")', 'provider::aws::arn_parse("x")', 'tonumber("abc")', 'replace("a", "/a/", "b")', 'slice([1], 0, 5)', 'coalesce(null, "")']) {
      const r = evaluateDetailed(src, scope())
      expect(r.value, src).toBeInstanceOf(Unknown)
    }
    expect(evaluateDetailed('cidrsubnet("10.0.0.0/30", 8, 1)', scope()).error).toMatch(/cannot add/)
  })

  it('functions with unknown arguments are unknown', () => {
    expect(ev('cidrsubnet(aws_instance.x.cidr, 8, 1)')).toBe(UNKNOWN)
    expect(ev('try(aws_instance.x.id, "a")')).toBe(UNKNOWN)
    expect(ev('coalesce(aws_instance.x.id, "a")')).toBe(UNKNOWN)
    expect(ev('lookup(var.tags, aws_instance.x.k, "d")')).toBe(UNKNOWN)
    expect(ev('contains([aws_instance.x.id, "a"], "a")')).toBe(true)
    expect(ev('contains([aws_instance.x.id], "a")')).toBe(UNKNOWN)
  })
})

describe('guards', () => {
  it('syntax errors give unknown with a reason', () => {
    for (const src of ['1 +', '"unterminated', '[1, 2', 'f(', '{ a = }', '%{ if x }']) {
      const r = evaluateDetailed(src, scope())
      expect(r.value, src).toBe(OPAQUE)
      expect(r.error, src).toBeTruthy()
    }
    expect(() => parseExpr('"%{ if true }x"')).toThrow(/endif/)
  })

  it('deep nesting is rejected instead of overflowing the stack', () => {
    const deep = '['.repeat(5000) + ']'.repeat(5000)
    expect(evaluateDetailed(deep, scope()).value).toBe(OPAQUE)
    const deepParens = '('.repeat(3000) + '1' + ')'.repeat(3000)
    expect(evaluate(deepParens, scope())).toBe(OPAQUE)
  })

  it('huge collections and runaway work stop at the limits', () => {
    expect(evaluateDetailed('range(1000000)', scope()).error).toMatch(/more than/)
    const r = evaluateDetailed('[for a in range(5000) : [for b in range(5000) : a * b]]', scope())
    expect(r.value).toBe(OPAQUE)
    expect(r.error).toMatch(/too complex|too large/)
    expect(evaluate('length(flatten([for a in range(200) : range(200)]))', scope())).toBe(OPAQUE)
  })

  it('self-referencing scopes do not hang (nested evaluation is capped)', () => {
    const loop: EvalScope = { ref: (root, attr) => (root === 'local' ? evaluate(`local.${attr}`, loop) : undefined) }
    expect(evaluate('local.a', loop)).toBe(OPAQUE)
  })
})

describe('display helpers', () => {
  it('showValue truncates and formats', () => {
    expect(showValue('plain')).toBe('plain')
    expect(showValue(['a', 1, true, null])).toBe('["a", 1, true, null]')
    expect(showValue(UNKNOWN)).toBe('(known after apply)')
    expect(showValue([OPAQUE, SENSITIVE])).toBe('[(not evaluated), (sensitive)]')
    expect(showValue('x'.repeat(500), 20)).toHaveLength(20)
  })

  it('hclLiteral only for fully known values', () => {
    expect(hclLiteral(['0.0.0.0/0'])).toBe('["0.0.0.0/0"]')
    expect(hclLiteral(22)).toBe('22')
    expect(hclLiteral(mkMap([['a', 'b']]))).toBe('{ "a" = "b" }')
    expect(hclLiteral([UNKNOWN])).toBeUndefined()
  })

  it('instance keys use Terraform address syntax', () => {
    expect(instanceKey(0)).toBe('[0]')
    expect(instanceKey('eu-west-1a')).toBe('["eu-west-1a"]')
  })
})
