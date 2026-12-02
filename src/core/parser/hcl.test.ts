import { describe, expect, it } from 'vitest'
import { codeOnly, literalValue, parseHcl } from './hcl'

describe('parseHcl', () => {
  it('reads blocks, labels, attributes and nested blocks with line numbers', () => {
    const f = parseHcl(
      `resource "aws_vpc" "main" {
  cidr_block = "10.0.0.0/16"
  tags = {
    Name = "main"
  }
  lifecycle { prevent_destroy = true }
}`,
      'main.tf',
    )
    expect(f.errors).toEqual([])
    const b = f.blocks[0]
    expect(b.type).toBe('resource')
    expect(b.labels).toEqual(['aws_vpc', 'main'])
    expect(b.attributes.map((a) => a.name)).toEqual(['cidr_block', 'tags'])
    expect(b.blocks[0].type).toBe('lifecycle')
    expect(b.line).toBe(1)
    expect(b.endLine).toBe(7)
  })

  it('survives heredocs containing braces and interpolation', () => {
    const f = parseHcl(
      `resource "aws_instance" "a" {
  user_data = <<EOF
echo "\${aws_vpc.main.id} } {"
EOF
  ami = "x"
}`,
      'a.tf',
    )
    expect(f.errors).toEqual([])
    expect(f.blocks[0].attributes.map((a) => a.name)).toEqual(['user_data', 'ami'])
  })

  it('recovers from a broken line and keeps parsing', () => {
    const f = parseHcl(`this is broken\nresource "null_resource" "ok" {}\n`, 'b.tf')
    expect(f.errors.length).toBe(1)
    expect(f.blocks.map((b) => b.labels[1])).toEqual(['ok'])
  })
})

describe('expression helpers', () => {
  it('codeOnly blanks string literals but keeps ${} interpolations', () => {
    const out = codeOnly('"prefix-${var.name}-suffix"')
    expect(out).toContain('var.name')
    expect(out).not.toContain('prefix')
  })

  it('literalValue returns plain constants only', () => {
    expect(literalValue('"hello"')).toBe('hello')
    expect(literalValue('42')).toBe('42')
    expect(literalValue('"${var.x}"')).toBeUndefined()
    expect(literalValue('var.x')).toBeUndefined()
  })
})
