import { describe, expect, it } from 'vitest'
import { buildProject } from '../../../core/model/build'
import { runChecks } from '../../../core/checks'
import { uid, type Design, type PropValue, type Service } from '../design'
import { generateAws, projectSlug } from './generate'
import { awsStarterDesign, envPlan, Graph, linkEffect, newAwsService } from './model'
import { parseCidr, validateAws } from './validate'
import { hclFile, block, obj, q } from './hcl'

const fileOf = (d: Design, path: string) => generateAws(d).files.find((f) => f.path === path)?.content ?? ''
const all = (d: Design) =>
  generateAws(d)
    .files.map((f) => f.content)
    .join('\n')
const issuesOf = (d: Design, sev: 'error' | 'warning' | 'info') =>
  validateAws(d, generateAws(d))
    .filter((i) => i.severity === sev)
    .map((i) => i.message)
const byName = (d: Design, name: string) => d.services.find((s) => s.name === name)!

/** a small design builder for tests */
function design(name = 'shop') {
  const d: Design = { target: 'aws', name, services: [], links: [], secrets: {} }
  const add = (templateId: string, sname: string, props: Record<string, PropValue> = {}) => {
    const s = newAwsService(templateId, d.services, 0, 0)
    s.name = sname
    s.props = { ...s.props, ...props }
    d.services.push(s)
    return s
  }
  const link = (a: Service, b: Service) => {
    const l = { id: uid(), from: a.id, to: b.id, waitHealthy: false, calls: 1 }
    d.links.push(l)
    return l
  }
  return { d, add, link }
}

/** VPC + IGW + NAT + 2 public + 2 private subnets */
function network() {
  const t = design()
  const vpc = t.add('aws-vpc', 'main')
  const igw = t.add('aws-igw', 'igw')
  const pa = t.add('aws-subnet-public', 'public-a', { cidr: '10.0.1.0/24', az: '0' })
  const pb = t.add('aws-subnet-public', 'public-b', { cidr: '10.0.2.0/24', az: '1' })
  const ra = t.add('aws-subnet-private', 'private-a', { cidr: '10.0.11.0/24', az: '0' })
  const rb = t.add('aws-subnet-private', 'private-b', { cidr: '10.0.12.0/24', az: '1' })
  const nat = t.add('aws-nat', 'nat')
  t.link(igw, vpc)
  for (const s of [pa, pb, ra, rb]) t.link(s, vpc)
  t.link(nat, pa)
  t.link(ra, nat)
  t.link(rb, nat)
  return { ...t, vpc, igw, pa, pb, ra, rb, nat }
}

describe('hcl writer', () => {
  it('escapes interpolation and aligns attributes like terraform fmt', () => {
    expect(q('a "b" ${c} %{d}\n')).toBe('"a \\"b\\" $${c} %%{d}\\n"')
    const out = hclFile([block('resource "x" "y"', [['a', '1'], ['long_name', '2'], '', ['tags', obj([['Name', '"n"'], ['awslogs-group', '"g"']])]])])
    expect(out).toBe('resource "x" "y" {\n  a         = 1\n  long_name = 2\n\n  tags = {\n    Name            = "n"\n    "awslogs-group" = "g"\n  }\n}\n')
  })

  it('parses CIDRs', () => {
    expect(parseCidr('10.0.1.0/24')).toEqual([167772416, 256])
    expect(parseCidr('10.0.1.5/24')).toBeNull()
    expect(parseCidr('300.0.0.0/8')).toBeNull()
    expect(parseCidr('nope')).toBeNull()
  })

  it('makes a safe project prefix', () => {
    expect(projectSlug('My App!')).toBe('my-app')
    expect(projectSlug('123')).toBe('app')
    expect(projectSlug('a-really-long-project-name-here')).toBe('a-really-long-projec')
  })
})

describe('AWS starter: generate', () => {
  const d = awsStarterDesign()
  const gen = generateAws(d)
  const file = (p: string) => gen.files.find((f) => f.path === p)?.content ?? ''

  it('writes an idiomatic multi-file project', () => {
    expect(gen.files.map((f) => f.path)).toEqual([
      'versions.tf',
      'variables.tf',
      'network.tf',
      'security.tf',
      'compute.tf',
      'loadbalancer.tf',
      'storage.tf',
      'monitoring.tf',
      'outputs.tf',
      'terraform.tfvars.example',
      '.gitignore',
    ])
  })

  it('pins Terraform and the AWS provider and tags everything', () => {
    const v = file('versions.tf')
    expect(v).toContain('required_version = ">= 1.6"')
    expect(v).toMatch(/aws = \{\n\s+source\s+= "hashicorp\/aws"\n\s+version = "~> 6.0"/)
    expect(v).toContain('default_tags {')
    expect(v).toMatch(/Project\s+= var.project/)
    expect(file('variables.tf')).toMatch(/variable "project" \{[\s\S]*default\s+= "my-app"[\s\S]*validation \{/)
    expect(file('variables.tf')).toMatch(/variable "deletion_protection" \{[\s\S]*default\s+= true/)
    expect(file('terraform.tfvars.example')).toMatch(/^api_image\s+= "public.ecr.aws\/nginx\/nginx:1.27"$/m)
  })

  it('uses secure defaults', () => {
    const storage = file('storage.tf')
    expect(storage).toMatch(/storage_encrypted\s+= true/)
    expect(storage).toMatch(/publicly_accessible\s+= false/)
    expect(storage).toMatch(/manage_master_user_password = true/)
    expect(storage).toMatch(/deletion_protection\s+= var.deletion_protection/)
    for (const flag of ['block_public_acls', 'block_public_policy', 'ignore_public_acls', 'restrict_public_buckets']) expect(storage).toMatch(new RegExp(`${flag}\\s+= true`))
    expect(storage).toContain('sse_algorithm = "AES256"')
    expect(file('network.tf')).toContain('resource "aws_default_security_group" "main"')
    // no passwords anywhere in the code
    expect(all(d)).not.toMatch(/password\s*=\s*"/i)
  })

  it('turns connections into security group rules, env vars and IAM', () => {
    const sec = file('security.tf')
    // the only public ingress is HTTP on the load balancer
    expect(sec.match(/cidr_ipv4\s+= "0.0.0.0\/0"/g)).toHaveLength(2) // alb ingress + api egress
    expect(sec).toMatch(/resource "aws_vpc_security_group_ingress_rule" "alb_http" \{[\s\S]*?from_port\s+= 80/)
    expect(sec).toMatch(/resource "aws_vpc_security_group_ingress_rule" "db_from_api" \{[\s\S]*?referenced_security_group_id = aws_security_group.api.id[\s\S]*?from_port\s+= 5432/)
    expect(sec).toMatch(/resource "aws_vpc_security_group_egress_rule" "alb_to_api"/)
    expect(sec).toContain('identifiers = ["ecs-tasks.amazonaws.com"]')
    expect(sec).toContain('resources = ["${aws_s3_bucket.assets.arn}/*"]')
    expect(sec).not.toMatch(/"\*"/)
    const compute = file('compute.tf')
    expect(compute).toMatch(/name\s+= "DB_HOST"\n\s+value = aws_db_instance.db.address/)
    expect(compute).toMatch(/name\s+= "BUCKET_NAME"/)
    expect(compute).toContain('valueFrom = "${aws_db_instance.db.master_user_secret[0].secret_arn}:password::"')
    expect(compute).toMatch(/"awslogs-group"\s+= aws_cloudwatch_log_group.logs.name/)
    expect(compute).toMatch(/subnets\s+= \[aws_subnet.private_a.id, aws_subnet.private_b.id\]/)
    expect(compute).toMatch(/load_balancer \{\n\s+target_group_arn = aws_lb_target_group.alb_api.arn/)
    expect(file('loadbalancer.tf')).toMatch(/subnets\s+= \[aws_subnet.public_a.id, aws_subnet.public_b.id\]/)
    expect(file('network.tf')).toMatch(/nat_gateway_id = aws_nat_gateway.nat.id/)
  })

  it('reads back through the viewer with no errors, no unresolved references and no high findings', () => {
    const p = buildProject(gen.files)
    expect(p.errors).toEqual([])
    expect(p.unresolved).toEqual([])
    expect(p.formats).toEqual(['terraform'])
    expect(p.nodes.size).toBe(60)
    const kinds = [...p.nodes.values()].reduce<Record<string, number>>((m, n) => ({ ...m, [n.kind]: (m[n.kind] ?? 0) + 1 }), {})
    expect(kinds).toEqual({ provider: 1, variable: 5, data: 5, resource: 43, output: 6 })
    expect(p.nodes.get('aws_db_instance.db')?.deps.map((x) => x.target)).toEqual(expect.arrayContaining(['aws_db_subnet_group.db', 'aws_security_group.db']))
    expect(runChecks(p).filter((f) => f.severity === 'high')).toEqual([])
    expect(runChecks(p)).toEqual([])
    // every resource maps back to the component it came from
    for (const n of p.nodes.values()) if (n.kind === 'resource') expect(gen.owners?.has(n.id), n.id).toBe(true)
  })

  it('validates clean', () => {
    expect(issuesOf(d, 'error')).toEqual([])
    expect(issuesOf(d, 'warning')).toEqual([])
  })
})

describe('AWS: every component', () => {
  // one of everything, wired the way the palette describes
  const t = network()
  const { add, link, d } = t
  const cluster = add('aws-ecs-cluster', 'cluster')
  const api = add('aws-ecs', 'api')
  const web = add('aws-asg', 'web')
  const bastion = add('aws-ec2', 'tools')
  const fn = add('aws-lambda', 'worker', { runtime: 'python3.13' })
  const alb = add('aws-alb', 'alb', { https: true })
  const db = add('aws-rds', 'db', { engine: 'mysql', version: '8.0', multiAz: true })
  const table = add('aws-dynamodb', 'orders', { rangeKey: 'createdAt' })
  const cache = add('aws-redis', 'cache', { nodes: '2' })
  const bucket = add('aws-s3', 'uploads')
  const site = add('aws-s3', 'site', { versioning: false })
  const jobs = add('aws-sqs', 'jobs')
  const events = add('aws-sns', 'events')
  const alerts = add('aws-sns', 'alerts')
  const cdn = add('aws-cloudfront', 'cdn')
  const dns = add('aws-dns', 'www', { zone: 'shop.dev' })
  const role = add('aws-iam-role', 'app-role')
  const fnRole = add('aws-iam-role', 'fn-role')
  const key = add('aws-kms', 'key')
  const secret = add('aws-secret', 'api-key')
  const logs = add('aws-log-group', 'logs')
  const alarm = add('aws-alarm', 'errors')
  const admin = add('aws-sg', 'vpn', { port: 22, cidr: '10.8.0.0/16' })
  link(alb, t.pa)
  link(alb, t.pb)
  link(alb, api)
  link(alb, web)
  link(alb, fn)
  for (const s of [api, web, fn, db, cache]) {
    link(s, t.ra)
    link(s, t.rb)
  }
  link(bastion, t.ra)
  link(bastion, role)
  link(bastion, admin)
  link(admin, t.vpc)
  link(api, cluster)
  for (const s of [api, web]) link(s, role)
  link(fn, fnRole)
  for (const target of [db, cache, bucket, jobs, events, table, secret, logs]) link(api, target)
  link(web, db)
  link(web, logs)
  link(fn, db)
  link(fn, table)
  link(fn, secret)
  link(fn, logs)
  link(jobs, fn)
  link(events, jobs)
  link(events, fn)
  for (const s of [bucket, table, secret, db]) link(s, key)
  link(cdn, site)
  link(cdn, alb)
  link(dns, cdn)
  link(alarm, alb)
  link(alarm, alerts)

  const gen = generateAws(d)
  const text = gen.files.map((f) => f.content).join('\n')

  it('reads back cleanly with no high findings', () => {
    const p = buildProject(gen.files)
    expect(p.errors).toEqual([])
    expect(p.unresolved).toEqual([])
    expect(runChecks(p).filter((f) => f.severity === 'high')).toEqual([])
    expect(gen.files.map((f) => f.path)).toEqual(expect.arrayContaining(['messaging.tf', 'edge.tf', 'src/worker/main.py']))
  })

  it('validates without errors', () => {
    expect(issuesOf(d, 'error')).toEqual([])
  })

  it('wires the less common pieces', () => {
    expect(text).toContain('resource "aws_lambda_event_source_mapping" "jobs_worker"')
    expect(text).toContain('resource "aws_sns_topic_subscription" "events_jobs"')
    expect(text).toContain('resource "aws_sqs_queue_policy" "jobs"')
    expect(text).toContain('resource "aws_lambda_permission" "alb_worker"')
    expect(text).toMatch(/target_type\s+= "lambda"/)
    expect(text).toMatch(/target_group_arns\s+= \[aws_lb_target_group.alb_web.arn\]/)
    expect(text).toMatch(/ssl_policy\s+= "ELBSecurityPolicy-TLS13-1-2-2021-06"/)
    expect(text).toContain('variable "alb_certificate_arn"')
    expect(text).toMatch(/values = \["\/web\/\*"\]/)
    expect(text).toContain('resource "aws_cloudfront_origin_access_control" "cdn_site"')
    expect(text).toMatch(/condition \{\n\s+test\s+= "StringEquals"\n\s+variable = "AWS:SourceArn"\n\s+values\s+= \[aws_cloudfront_distribution.cdn.arn\]/)
    expect(text).toMatch(/alias \{\n\s+name\s+= aws_cloudfront_distribution.cdn.domain_name/)
    expect(text).toMatch(/LoadBalancer = aws_lb.alb.arn_suffix/)
    expect(text).toMatch(/alarm_actions\s+= \[aws_sns_topic.alerts.arn\]/)
    // alarms can't publish to a topic using the AWS-managed SNS key
    expect(text).toMatch(/resource "aws_sns_topic" "events" \{\n\s+name\s+= "\$\{var.project\}-events"\n\s+kms_master_key_id = "alias\/aws\/sns"/)
    expect(text).not.toMatch(/resource "aws_sns_topic" "alerts" \{[^}]*kms_master_key_id/)
    expect(text).toMatch(/kms_key_id\s+= aws_kms_key.key.arn/)
    expect(text).toContain('resource "random_password" "api_key"')
    expect(text).toContain('secret_string = random_password.api_key.result')
    expect(text).toMatch(/http_tokens\s+= "required"/)
    expect(text).toContain('resource "aws_iam_instance_profile" "app_role"')
    expect(text).toContain('policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"')
    // the Lambda reads the DB password itself; Fargate gets it injected
    expect(text).toMatch(/DB_SECRET_ARN\s+= aws_db_instance.db.master_user_secret\[0\].secret_arn/)
    expect(text).toMatch(/name\s+= "API_KEY"\n\s+valueFrom = aws_secretsmanager_secret.api_key.arn/)
    // decrypt permission for data encrypted with the customer key
    expect(text).toMatch(/sid\s+= "KeyUse"/)
    expect(text).toContain('hashicorp/archive')
    expect(text).toContain('hashicorp/random')
  })

  it('names env vars without clashes', () => {
    const g = new Graph(d)
    const keys = envPlan(g, api).map((e) => e.key)
    expect(keys).toEqual(['DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD', 'REDIS_HOST', 'REDIS_PORT', 'BUCKET_NAME', 'QUEUE_URL', 'TOPIC_ARN', 'TABLE_NAME', 'API_KEY'])
    api.env = [{ key: 'DB_HOST', value: 'override' }]
    expect(envPlan(g, api).map((e) => e.key).slice(0, 2)).toEqual(['DB_DB_HOST', 'DB_DB_PORT'])
    api.env = []
  })
})

describe('AWS validate', () => {
  it('flags a database in public subnets, and not in private ones', () => {
    const t = network()
    const db = t.add('aws-rds', 'db')
    t.link(db, t.pa)
    t.link(db, t.pb)
    expect(issuesOf(t.d, 'error').join('\n')).toContain('db is placed in public subnet public-a, public-b.')
    const ok = network()
    const db2 = ok.add('aws-rds', 'db')
    ok.link(db2, ok.ra)
    ok.link(db2, ok.rb)
    expect(issuesOf(ok.d, 'error')).toEqual([])
  })

  it('needs two zones for a load balancer and a database', () => {
    const t = network()
    const alb = t.add('aws-alb', 'alb')
    t.link(alb, t.pa)
    expect(issuesOf(t.d, 'error').join('\n')).toContain('alb needs subnets in at least two Availability Zones (has 1).')
    t.pb.props = { ...t.pb.props, az: '0' }
    t.link(alb, t.pb)
    expect(issuesOf(t.d, 'error').join('\n')).toContain("alb's subnets are all in the same Availability Zone.")
  })

  it('wants an internet gateway for public subnets and an internet-facing ALB in them', () => {
    const t = network()
    t.d.links = t.d.links.filter((l) => l.from !== t.igw.id)
    expect(issuesOf(t.d, 'error').join('\n')).toContain('public-a is public, but main has no internet gateway.')
    const u = network()
    const alb = u.add('aws-alb', 'alb')
    u.link(alb, u.ra)
    u.link(alb, u.rb)
    expect(issuesOf(u.d, 'error').join('\n')).toContain('alb is internet-facing but placed in private subnet private-a, private-b.')
  })

  it('wants NAT gateways in public subnets, and warns about private apps with no way out', () => {
    const t = network()
    t.d.links = t.d.links.filter((l) => l.from !== t.nat.id)
    t.link(t.nat, t.ra)
    expect(issuesOf(t.d, 'error').join('\n')).toContain('nat cannot sit in the private subnet private-a.')
    const u = network()
    u.d.links = u.d.links.filter((l) => l.to !== u.nat.id)
    const cluster = u.add('aws-ecs-cluster', 'cluster')
    const api = u.add('aws-ecs', 'api')
    u.link(api, cluster)
    u.link(api, u.ra)
    expect(issuesOf(u.d, 'warning').join('\n')).toContain('api is in private subnets without a NAT gateway')
  })

  it('requires an IAM role for Lambda and for apps that use AWS APIs', () => {
    const t = network()
    const fn = t.add('aws-lambda', 'fn')
    expect(issuesOf(t.d, 'error').join('\n')).toContain('fn has no IAM role.')
    const role = t.add('aws-iam-role', 'role')
    t.link(fn, role)
    expect(issuesOf(t.d, 'error')).toEqual([])

    const u = network()
    const cluster = u.add('aws-ecs-cluster', 'cluster')
    const api = u.add('aws-ecs', 'api')
    const bucket = u.add('aws-s3', 'files')
    u.link(api, cluster)
    u.link(api, u.ra)
    u.link(api, bucket)
    expect(issuesOf(u.d, 'error').join('\n')).toContain('api uses files but has no IAM role to do it with.')
    u.link(api, u.add('aws-iam-role', 'role'))
    expect(issuesOf(u.d, 'error')).toEqual([])
  })

  it('requires a cluster and a valid Fargate size for ECS', () => {
    const t = network()
    const api = t.add('aws-ecs', 'api', { cpu: '256', memory: '4096' })
    t.link(api, t.ra)
    const errors = issuesOf(t.d, 'error').join('\n')
    expect(errors).toContain('api is not in an ECS cluster.')
    expect(errors).toContain('Fargate does not offer 256 CPU units with 4096 MB.')
  })

  it('blocks admin ports open to the internet (and the security check agrees)', () => {
    const t = network()
    const sg = t.add('aws-sg', 'ssh', { port: 22, cidr: '0.0.0.0/0' })
    t.link(sg, t.vpc)
    t.link(t.add('aws-ec2', 'box'), sg)
    expect(issuesOf(t.d, 'error').join('\n')).toContain('ssh opens port 22 to the whole internet.')
    expect(issuesOf(t.d, 'warning').join('\n')).toContain('Security check: SSH (22) open to the internet.')
    sg.props = { ...sg.props, cidr: '10.8.0.0/16' }
    expect(issuesOf(t.d, 'error').join('\n')).not.toContain('ssh opens')
    expect(issuesOf(t.d, 'warning').join('\n')).not.toContain('Security check')
  })

  it('checks subnet ranges', () => {
    const t = network()
    t.rb.props = { ...t.rb.props, cidr: '10.1.0.0/24' }
    t.ra.props = { ...t.ra.props, cidr: '10.0.1.0/24' }
    const errors = issuesOf(t.d, 'error').join('\n')
    expect(errors).toContain("private-b (10.1.0.0/24) is outside main's range 10.0.0.0/16.")
    expect(errors).toMatch(/private-a and public-a overlap|public-a and private-a overlap/)
  })

  it('explains connections that point the wrong way or mean nothing', () => {
    const t = network()
    const bucket = t.add('aws-s3', 'files')
    const fn = t.add('aws-lambda', 'fn')
    t.link(fn, t.add('aws-iam-role', 'role'))
    t.link(bucket, fn)
    t.link(bucket, t.vpc)
    const warnings = issuesOf(t.d, 'warning').join('\n')
    expect(warnings).toContain('files → fn points the wrong way.')
    expect(warnings).toContain('files → main does nothing in Terraform.')
    expect(linkEffect(fn, bucket)).toContain('BUCKET_NAME')
  })

  it('wants the queue visibility timeout to cover the function timeout', () => {
    const t = network()
    const fn = t.add('aws-lambda', 'fn', { timeout: 120 })
    t.link(fn, t.add('aws-iam-role', 'role'))
    const jobs = t.add('aws-sqs', 'jobs', { visibility: 30 })
    t.link(jobs, fn)
    expect(issuesOf(t.d, 'error').join('\n')).toContain("jobs's visibility timeout (30 s) is shorter than fn's timeout (120 s).")
    jobs.props = { ...jobs.props, visibility: 720 }
    expect(issuesOf(t.d, 'error')).toEqual([])
  })

  it('maps security findings back to the component', () => {
    const t = network()
    const sg = t.add('aws-sg', 'ssh', { port: 22, cidr: '0.0.0.0/0' })
    t.link(sg, t.vpc)
    const gen = generateAws(t.d)
    const hit = validateAws(t.d, gen).find((i) => i.message.startsWith('Security check'))
    expect(hit?.serviceId).toBe(sg.id)
  })

  it('reports an empty canvas and keeps half-built designs parseable', () => {
    expect(issuesOf({ target: 'aws', name: 'x', services: [], links: [], secrets: {} }, 'info')).toEqual(['The canvas is empty.'])
    // every component alone, unconnected: errors in the Problems tab, but the files still parse
    const t = design()
    for (const id of ['aws-subnet-public', 'aws-nat', 'aws-ecs', 'aws-lambda', 'aws-alb', 'aws-rds', 'aws-redis', 'aws-cloudfront', 'aws-dns', 'aws-alarm', 'aws-sg', 'aws-asg', 'aws-ec2', 'aws-igw'])
      t.add(id, id.slice(4))
    const p = buildProject(generateAws(t.d).files)
    expect(p.errors).toEqual([])
    expect(issuesOf(t.d, 'error').length).toBeGreaterThan(5)
  })

  it('accepts the AWS starter after renaming and moving cards', () => {
    const d = awsStarterDesign()
    byName(d, 'api').x = 999
    expect(fileOf(d, 'compute.tf')).toBe(fileOf(awsStarterDesign(), 'compute.tf'))
  })
})
