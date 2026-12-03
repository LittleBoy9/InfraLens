import { describe, expect, it } from 'vitest'
import { buildProject, type Project, type SourceFile } from '../model/build'
import { computeView } from '../model/view'
import { diffProjects } from '../model/diff'
import { buildLineMap } from '../model/sourceMap'
import { runChecks } from '../checks'

const tf = (main: string, extra: SourceFile[] = []) => buildProject([{ path: 'main.tf', content: main }, ...extra])
const deps = (p: Project, id: string) => p.nodes.get(id)?.deps.map((d) => d.target) ?? []
const ids = (p: Project, prefix: string) => [...p.nodes.keys()].filter((k) => k.startsWith(prefix))

describe('count / for_each expansion', () => {
  it('count = var.n (from terraform.tfvars) makes one node per instance', () => {
    const p = tf(
      `variable "n" {
  default = 1
}
resource "aws_instance" "web" {
  count         = var.n
  instance_type = "t3.micro"
  tags = { Name = "web-\${count.index}" }
}`,
      [{ path: 'terraform.tfvars', content: 'n = 3\n' }],
    )
    expect(ids(p, 'aws_instance.web')).toEqual(['aws_instance.web[0]', 'aws_instance.web[1]', 'aws_instance.web[2]'])
    const w2 = p.nodes.get('aws_instance.web[2]')!
    expect(w2.name).toBe('web[2]')
    expect(w2.count).toBeUndefined()
    expect(w2.evaluated?.tags).toBe('{ Name = "web-2" }')
    expect(w2.notes?.[0]).toMatch(/Copy 3 of 3.*count.index = 2/)
    expect(p.waves).toEqual([['aws_instance.web[0]', 'aws_instance.web[1]', 'aws_instance.web[2]']])
  })

  it('keeps one ×N block when count is only known after apply', () => {
    const p = tf(`data "aws_availability_zones" "az" {}
resource "aws_subnet" "s" {
  count = length(data.aws_availability_zones.az.names)
}`)
    expect(ids(p, 'aws_subnet.s')).toEqual(['aws_subnet.s'])
    expect(p.nodes.get('aws_subnet.s')?.count).toBe('length(data.aws_availability_zones.az.names)')
    expect(p.nodes.get('aws_subnet.s')?.instances).toBeUndefined()
  })

  it('for_each over a map: sorted keys, each.key / each.value per instance', () => {
    const p = tf(`locals {
  subnets = {
    b = "10.0.2.0/24"
    a = "10.0.1.0/24"
  }
}
resource "aws_subnet" "private" {
  for_each   = local.subnets
  cidr_block = each.value
  tags       = { Name = "private-\${each.key}" }
}`)
    expect(ids(p, 'aws_subnet.private')).toEqual(['aws_subnet.private["a"]', 'aws_subnet.private["b"]'])
    const b = p.nodes.get('aws_subnet.private["b"]')!
    expect(b.evaluated?.cidr_block).toBe('10.0.2.0/24')
    expect(b.evaluated?.tags).toBe('{ Name = "private-b" }')
    expect(b.notes?.[0]).toBe('One of 2 copies made by for_each (each.key = "b", each.value = 10.0.2.0/24).')
  })

  it('for_each over toset() and a for expression', () => {
    const p = tf(`variable "envs" {
  default = ["prod", "dev", "prod"]
}
resource "aws_s3_bucket" "b" {
  for_each = toset([for e in var.envs : upper(e)])
  bucket   = "logs-\${lower(each.key)}"
}`)
    expect(ids(p, 'aws_s3_bucket.b')).toEqual(['aws_s3_bucket.b["DEV"]', 'aws_s3_bucket.b["PROD"]'])
    expect(p.nodes.get('aws_s3_bucket.b["PROD"]')?.evaluated?.bucket).toBe('logs-prod')
  })

  it('collapses more than 50 instances into one block with a note', () => {
    const p = tf(`resource "aws_instance" "fleet" {
  count = 120
}`)
    const n = p.nodes.get('aws_instance.fleet')!
    expect(ids(p, 'aws_instance.fleet')).toHaveLength(1)
    expect(n.instances).toBe(120)
    expect(n.notes?.[0]).toMatch(/120 copies; they are drawn as one block \(more than 50\)/)
  })

  it('count = 0 creates nothing: the block stays, but is not a step', () => {
    const p = tf(`variable "enabled" {
  default = false
}
resource "aws_eip" "x" {
  count = var.enabled ? 1 : 0
}
resource "aws_vpc" "v" {}`)
    const n = p.nodes.get('aws_eip.x')!
    expect(n.instances).toBe(0)
    expect(n.creatable).toBe(false)
    expect(n.notes?.[0]).toMatch(/is 0: nothing is created/)
    expect(p.waves.flat()).toEqual(['aws_vpc.v'])
  })
})

describe('references to instances', () => {
  const p = tf(`resource "aws_subnet" "s" {
  count = 3
}
resource "aws_route_table_association" "rta" {
  count     = 3
  subnet_id = aws_subnet.s[count.index].id
}
resource "aws_nat_gateway" "nat" {
  subnet_id = aws_subnet.s[1].id
}
resource "aws_lb" "lb" {
  subnets = aws_subnet.s[*].id
}
resource "aws_db_subnet_group" "g" {
  subnet_ids = [for s in aws_subnet.s : s.id]
}
resource "aws_instance" "i" {
  subnet_id  = aws_subnet.s[var.pick].id
  depends_on = [aws_subnet.s]
}
variable "pick" {}`)
  const all = ['aws_subnet.s[0]', 'aws_subnet.s[1]', 'aws_subnet.s[2]']

  it('x[count.index] → the matching copy', () => {
    expect(deps(p, 'aws_route_table_association.rta[2]')).toEqual(['aws_subnet.s[2]'])
  })
  it('x[1] → that copy', () => {
    expect(deps(p, 'aws_nat_gateway.nat')).toEqual(['aws_subnet.s[1]'])
  })
  it('x[*], x in a for, depends_on = [x] and an unknown index → every copy', () => {
    expect(deps(p, 'aws_lb.lb')).toEqual(all)
    expect(deps(p, 'aws_db_subnet_group.g')).toEqual(all)
    expect(deps(p, 'aws_instance.i')).toEqual(expect.arrayContaining([...all, 'var.pick']))
    expect(p.nodes.get('aws_instance.i')!.deps.filter((d) => d.explicit).map((d) => d.target)).toEqual(all)
  })
  it('waves follow the instance edges', () => {
    expect(p.nodes.get('aws_subnet.s[0]')?.wave).toBe(0)
    expect(p.nodes.get('aws_route_table_association.rta[0]')?.wave).toBe(1)
    expect(p.applyDeps.get('aws_nat_gateway.nat')).toEqual(new Set(['aws_subnet.s[1]']))
  })

  it('for_each copies reference each other by key', () => {
    const q = tf(`variable "zones" {
  default = { a = "10.0.1.0/24", b = "10.0.2.0/24" }
}
resource "aws_subnet" "s" {
  for_each   = var.zones
  cidr_block = each.value
}
resource "aws_route_table_association" "r" {
  for_each  = var.zones
  subnet_id = aws_subnet.s[each.key].id
}`)
    expect(deps(q, 'aws_route_table_association.r["b"]')).toEqual(['var.zones', 'aws_subnet.s["b"]'])
    expect(q.unresolved).toEqual([])
  })
})

describe('modules', () => {
  const mod: SourceFile[] = [
    {
      path: 'modules/net/main.tf',
      content: `variable "cidr" {}
variable "name" {
  default = "net"
}
resource "aws_vpc" "this" {
  cidr_block = var.cidr
  tags       = { Name = var.name }
}
output "vpc_id" {
  value = aws_vpc.this.id
}
output "label" {
  value = "\${var.name}:\${var.cidr}"
}`,
    },
  ]

  it('module for_each makes one box per instance with its own inputs', () => {
    const p = tf(
      `module "net" {
  source   = "./modules/net"
  for_each = { blue = "10.1.0.0/16", green = "10.2.0.0/16" }
  cidr     = each.value
  name     = "net-\${each.key}"
}
resource "aws_instance" "app" {
  subnet_id = module.net["green"].vpc_id
}
resource "aws_eip" "all" {
  depends_on = [module.net]
}
locals {
  labels = [for k, m in module.net : m.label]
}`,
      mod,
    )
    expect(p.nodes.get('module.net["blue"]')?.expanded).toBe(true)
    expect(p.nodes.has('module.net')).toBe(false)
    const vpc = p.nodes.get('module.net["green"].aws_vpc.this')!
    expect(vpc.moduleId).toBe('module.net["green"]')
    expect(vpc.evaluated?.cidr_block).toBe('10.2.0.0/16')
    expect(vpc.evaluated?.tags).toBe('{ Name = "net-green" }')
    expect(p.nodes.get('module.net["blue"].var.name')?.resolved).toBe('net-blue')
    // module.net["green"].vpc_id → that instance's output only
    expect(deps(p, 'aws_instance.app')).toEqual(['module.net["green"].output.vpc_id'])
    expect(p.applyDeps.get('aws_instance.app')).toEqual(new Set(['module.net["green"].aws_vpc.this']))
    // depends_on = [module.net] waits for every instance
    expect(p.applyDeps.get('aws_eip.all')).toEqual(new Set(['module.net["blue"].aws_vpc.this', 'module.net["green"].aws_vpc.this']))
    // module outputs evaluate through the child module
    expect(p.nodes.get('local.labels')?.evaluated?.labels).toBe('["net-blue:10.1.0.0/16", "net-green:10.2.0.0/16"]')
    // the Easy view nests each copy's resources in its own box
    const v = computeView(p, 'easy')
    expect(v.nodes.find((n) => n.id === 'module.net["blue"].aws_vpc.this')?.parent).toBe('module.net["blue"]')
  })

  it('module count with an unknown value keeps one box', () => {
    const p = tf(
      `data "aws_regions" "r" {}
module "net" {
  source = "./modules/net"
  count  = length(data.aws_regions.r.names)
  cidr   = "10.\${count.index}.0.0/16"
}`,
      mod,
    )
    expect(p.nodes.get('module.net')?.expanded).toBe(true)
    expect(p.nodes.has('module.net.aws_vpc.this')).toBe(true)
  })

  it('registry modules with count become one block per instance', () => {
    const p = tf(`module "bucket" {
  source  = "terraform-aws-modules/s3-bucket/aws"
  count   = 2
  bucket  = "logs-\${count.index}"
}`)
    expect(ids(p, 'module.bucket')).toEqual(['module.bucket[0]', 'module.bucket[1]'])
    expect(p.nodes.get('module.bucket[1]')?.evaluated?.bucket).toBe('logs-1')
    expect(p.waves.flat()).toEqual(['module.bucket[0]', 'module.bucket[1]'])
  })
})

describe('values shown in the details panel', () => {
  const p = tf(
    `variable "env" {
  default = "dev"
}
variable "token" {
  sensitive = true
  default   = "s3cr3t"
}
locals {
  name   = "app-\${var.env}-\${terraform.workspace}"
  a      = local.b
  b      = local.a
  module = path.module
}
resource "aws_instance" "x" {
  ami           = data.aws_ami.u.id
  instance_type = var.env == "prod" ? "m5.large" : "t3.micro"
  user_data     = templatefile("init.sh", {})
  api_token     = var.token
  password      = local.name
}
data "aws_ami" "u" {}
output "name" {
  value     = local.name
  sensitive = true
}`,
    [{ path: 'prod.auto.tfvars', content: 'env = "prod"\n' }],
  )

  it('evaluates variables (tfvars wins), locals, workspace and path', () => {
    expect(p.nodes.get('local.name')?.evaluated?.name).toBe('app-prod-default')
    expect(p.nodes.get('local.module')?.evaluated?.module).toBe('.')
    expect(p.nodes.get('aws_instance.x')?.evaluated?.instance_type).toBe('m5.large')
  })

  it('marks resource / data references as known after apply and skips what it cannot evaluate', () => {
    const ev = p.nodes.get('aws_instance.x')!.evaluated!
    expect(ev.ami).toBe('(known after apply)')
    expect(ev.user_data).toBeUndefined() // templatefile() reads a file: not evaluated
  })

  it('never shows sensitive or secret-looking values', () => {
    const ev = p.nodes.get('aws_instance.x')!.evaluated!
    expect(ev.api_token).toBe('(sensitive)')
    expect(ev.password).toBe('(hidden)')
    expect(p.nodes.get('output.name')?.evaluated?.value).toBe('(hidden)')
    expect(JSON.stringify([...p.nodes.values()].map((n) => [n.evaluated, n.resolved]))).not.toContain('s3cr3t')
  })

  it('detects local cycles without hanging', () => {
    expect(p.nodes.get('local.a')?.evaluated).toBeUndefined()
    expect(p.nodes.get('local.a')?.notes?.[0]).toMatch(/cycle/)
    expect(p.nodes.get('local.b')?.notes?.[0]).toMatch(/cycle/)
  })
})

describe('security checks see folded constants only', () => {
  const sg = (cidrs: string) => `resource "aws_security_group" "ssh" {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ${cidrs}
  }
}`
  const ruleHits = (p: Project) => runChecks(p).filter((f) => f.ruleId === 'tf-open-ingress')

  it('flags a local that is a literal world range', () => {
    expect(ruleHits(tf(`locals {\n  world = ["0.0.0.0/0"]\n}\n${sg('local.world')}`))).toHaveLength(1)
    expect(ruleHits(tf(`locals {\n  world = "0.0.0.0/0"\n}\n${sg('[local.world]')}`))).toHaveLength(1)
  })

  it('never flags a root variable, even with a world-open default', () => {
    expect(ruleHits(tf(`variable "cidrs" {\n  default = ["0.0.0.0/0"]\n}\n${sg('var.cidrs')}`))).toHaveLength(0)
    expect(ruleHits(tf(`variable "c" {\n  default = "0.0.0.0/0"\n}\nlocals {\n  world = [var.c]\n}\n${sg('local.world')}`))).toHaveLength(0)
  })

  it('flags a module argument that fixes the value', () => {
    const p = buildProject([
      { path: 'main.tf', content: 'module "fw" {\n  source = "./fw"\n  cidrs  = ["0.0.0.0/0"]\n}\n' },
      { path: 'fw/main.tf', content: `variable "cidrs" {}\n${sg('var.cidrs')}` },
    ])
    expect(ruleHits(p).map((f) => f.nodeId)).toEqual(['module.fw.aws_security_group.ssh'])
  })

  it('reports a finding on a counted block once', () => {
    const p = tf(sg('["0.0.0.0/0"]').replace('"ssh" {', '"ssh" {\n  count = 3'))
    expect(ids(p, 'aws_security_group.ssh')).toHaveLength(3)
    expect(ruleHits(p).map((f) => f.nodeId)).toEqual(['aws_security_group.ssh[0]'])
  })
})

describe('other views of an expanded project', () => {
  const v = (n: number) => tf(`resource "aws_subnet" "s" {\n  count = ${n}\n}\n`)

  it('diff mode sees added and removed instances', () => {
    const d = diffProjects(v(2), v(3))
    expect(d.nodes.get('aws_subnet.s[2]')?.status).toBe('added')
    // the block's count setting changed, so its existing copies show that change
    expect(d.nodes.get('aws_subnet.s[0]')?.status).toBe('changed')
    expect(d.nodes.get('aws_subnet.s[0]')?.changes.map((c) => c.name)).toEqual(['count'])
  })

  it('the code panel maps the block to its first instance', () => {
    const p = v(2)
    const map = buildLineMap(p, 'main.tf', 3)
    expect(map.owner[1]).toBe('aws_subnet.s[0]')
  })
})
