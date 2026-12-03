/**
 * Instant checks on a Terraform (AWS) design. Errors would make `terraform
 * apply` fail or build something broken; warnings are risky or probably not
 * what you meant; info is advice. The generated files are also read back
 * through the viewer's Terraform adapter and security checks.
 */
import { buildProject } from '../../../core/model/build'
import { runChecks } from '../../../core/checks'
import type { Design, Generated, Service } from '../design'
import type { Issue, Severity } from '../validate'
import { awsName, COMPUTE, flag, Graph, is, isPublic, kindOf, KMS_USERS, LISTENS, linkEffect, NEEDS_IAM, num, PLACED, str, tfName, tplOf, WATCHABLE } from './model'
import { projectSlug } from './generate'

const NAME_RE = /^[a-z][a-z0-9_-]*$/
/** admin / database ports that must never be open to the world */
const SENSITIVE_PORTS = new Set([22, 3389, 23, 21, 445, 3306, 5432, 1433, 1521, 27017, 6379, 9200, 11211, 2375, 2376, 6443, 2379, 9092])
const WORLD = /^(0\.0\.0\.0\/0|::\/0)$/
/** valid Fargate cpu → memory (MB) combinations */
const FARGATE: Record<string, number[]> = {
  '256': [512, 1024, 2048],
  '512': [1024, 2048, 3072, 4096],
  '1024': [2048, 3072, 4096, 5120, 6144, 7168, 8192],
  '2048': [4096, 5120, 6144, 7168, 8192, 9216, 10240, 11264, 12288, 13312, 14336, 15360, 16384],
  '4096': Array.from({ length: 23 }, (_, i) => 8192 + i * 1024),
}

/** "10.0.1.0/24" → [first address, size], or null when it isn't an IPv4 CIDR */
export function parseCidr(cidr: string): [number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr.trim())
  if (!m) return null
  const parts = m.slice(1, 5).map(Number)
  const bits = Number(m[5])
  if (parts.some((p) => p > 255) || bits > 32) return null
  const ip = ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]
  const size = 2 ** (32 - bits)
  if (ip % size !== 0) return null // host bits set: AWS rejects it
  return [ip, size]
}
const inside = (a: [number, number], b: [number, number]) => a[0] >= b[0] && a[0] + a[1] <= b[0] + b[1]
const overlaps = (a: [number, number], b: [number, number]) => a[0] < b[0] + b[1] && b[0] < a[0] + a[1]

export function validateAws(design: Design, gen: Generated): Issue[] {
  const issues: Issue[] = []
  const svcs = design.services
  const g = new Graph(design)
  const push = (severity: Severity, s: Service | undefined, message: string, fix?: string, linkId?: string) => issues.push({ severity, serviceId: s?.id, linkId, message, fix })

  if (!svcs.length) return [{ severity: 'info', message: 'The canvas is empty.', fix: 'Drag AWS components from the left panel, or load the AWS web app starter.' }]

  // ---- names
  const seen = new Map<string, string>()
  const project = projectSlug(design.name)
  for (const s of svcs) {
    if (!NAME_RE.test(s.name)) push('error', s, `"${s.name}" is not a valid name.`, 'Use lowercase letters, numbers, "-" or "_", starting with a letter.')
    const tf = tfName(s.name)
    if (seen.has(tf)) push('error', s, `Two components are called "${s.name}" (or differ only in - and _).`, 'Names become Terraform names: rename one of them.')
    seen.set(tf, s.id)
    // ALB, target group and ElastiCache names are capped at 32 / 40 characters including the project prefix
    const long = is(s, 'alb') ? g.out(s, 'ecs', 'asg', 'ec2', 'lambda').map((t) => `${project}-${awsName(tfName(s.name))}-${awsName(tfName(t.name))}`) : is(s, 'redis', 'rds', 'sqs', 'dynamodb', 'lambda') ? [`${project}-${awsName(tfName(s.name))}`] : []
    const tooLong = long.find((x) => x.length > 32)
    if (tooLong) push('warning', s, `${s.name}: the AWS name "${tooLong}" is longer than 32 characters.`, 'Load balancers and target groups allow 32 characters: use a shorter project or component name.')
  }
  if (project !== design.name) push('info', undefined, `The project prefix will be "${project}".`, 'AWS names allow lowercase letters, digits and -, up to 20 characters here; change the project name to choose it yourself.')

  // ---- network
  const vpcs = g.all('vpc')
  for (const v of vpcs) {
    const c = parseCidr(str(v, 'cidr'))
    if (!c) push('error', v, `${v.name}: "${str(v, 'cidr')}" is not a valid IPv4 CIDR.`, 'Use a network address like 10.0.0.0/16.')
    else if (c[1] > 2 ** 16 || c[1] < 2 ** 4) push('error', v, `${v.name}: a VPC range must be between /16 and /28.`, 'Use e.g. 10.0.0.0/16.')
    if (g.in(v, 'igw').length > 1) push('error', v, `${v.name} has more than one internet gateway.`, 'A VPC can have only one internet gateway: remove the extra one.')
  }
  const subnets = g.all('subnet')
  for (const s of subnets) {
    const v = g.out(s, 'vpc')
    if (!v.length) push('error', s, `${s.name} is not in a VPC.`, vpcs.length ? `Connect ${s.name} to its VPC (drag from ${s.name} to the VPC).` : 'Add a VPC and connect the subnet to it.')
    else if (v.length > 1) push('error', s, `${s.name} is connected to ${v.length} VPCs.`, 'A subnet belongs to exactly one VPC: remove the extra connection.')
    const c = parseCidr(str(s, 'cidr'))
    const vc = v[0] ? parseCidr(str(v[0], 'cidr')) : null
    if (!c) push('error', s, `${s.name}: "${str(s, 'cidr')}" is not a valid IPv4 CIDR.`, 'Use a network address like 10.0.1.0/24.')
    else {
      if (c[1] < 16) push('error', s, `${s.name}: a subnet must be /28 or larger.`)
      if (vc && !inside(c, vc)) push('error', s, `${s.name} (${str(s, 'cidr')}) is outside ${v[0].name}'s range ${str(v[0], 'cidr')}.`, `Pick a range inside ${str(v[0], 'cidr')}.`)
      for (const o of subnets) {
        if (o === s || svcs.indexOf(o) > svcs.indexOf(s) || g.vpcOf(o) !== g.vpcOf(s)) continue
        const oc = parseCidr(str(o, 'cidr'))
        if (oc && overlaps(c, oc)) push('error', s, `${s.name} and ${o.name} overlap (${str(s, 'cidr')} / ${str(o, 'cidr')}).`, 'Subnets in one VPC need separate ranges, e.g. 10.0.1.0/24 and 10.0.2.0/24.')
      }
    }
    const vpc = g.vpcOf(s)
    if (isPublic(s) && vpc && !g.in(vpc, 'igw').length)
      push('error', s, `${s.name} is public, but ${vpc.name} has no internet gateway.`, `Add an internet gateway and connect it to ${vpc.name}; public subnets route to the internet through it.`)
    const nats = g.out(s, 'nat')
    if (!isPublic(s) && nats.length > 1) push('warning', s, `${s.name} is connected to ${nats.length} NAT gateways; only ${nats[0].name} is used.`, 'Connect each private subnet to one NAT gateway (ideally one in the same zone).')
    const natSubnet = nats[0] ? g.out(nats[0], 'subnet')[0] : undefined
    if (!isPublic(s) && natSubnet && g.vpcOf(natSubnet) !== vpc)
      push('error', s, `${s.name} routes through ${nats[0].name}, which is in another VPC.`, 'Use a NAT gateway in a public subnet of the same VPC.')
  }
  for (const igw of g.all('igw')) if (g.out(igw, 'vpc').length !== 1) push('error', igw, `${igw.name} must be connected to exactly one VPC.`, `Drag from ${igw.name} to its VPC.`)
  for (const nat of g.all('nat')) {
    const subs = g.out(nat, 'subnet')
    if (!subs.length) push('error', nat, `${nat.name} is not placed in a subnet.`, 'Connect it to a public subnet: a NAT gateway needs a route to the internet gateway.')
    else if (!subs.some(isPublic)) push('error', nat, `${nat.name} has no public subnet to sit in.`, 'Connect it to a public subnet; private subnets have no route to the internet.')
    else if (subs.length > 1) push('warning', nat, `${nat.name} is connected to ${subs.length} subnets; only ${subs.find(isPublic)?.name} is used.`, 'A NAT gateway lives in one subnet. Add one NAT per zone for high availability.')
    if (!g.in(nat, 'subnet').length) push('warning', nat, `No private subnet uses ${nat.name}.`, 'Connect private subnets to it (drag from the subnet to the NAT gateway), or remove it: NAT gateways are billed per hour.')
  }

  // ---- placement
  const twoZones = (s: Service, what: string, needPublic?: boolean, needPrivate?: boolean) => {
    const subs = g.subnets(s)
    if (subs.length < 2) push('error', s, `${s.name} needs subnets in at least two Availability Zones (has ${subs.length}).`, `Connect ${s.name} to ${needPublic ? 'two public' : needPrivate ? 'two private' : 'two'} subnets in different zones; ${what}.`)
    else if (new Set(subs.map((x) => num(x, 'az', 0))).size < 2) push('error', s, `${s.name}'s subnets are all in the same Availability Zone.`, `Use subnets in two different zones; ${what}.`)
    return subs
  }
  for (const s of svcs) {
    const k = kindOf(s)
    if (!k) continue
    const subs = g.subnets(s)
    if (k === 'alb') {
      twoZones(s, 'AWS requires it for a load balancer', true)
      const priv = subs.filter((x) => !isPublic(x))
      if (priv.length) push('error', s, `${s.name} is internet-facing but placed in private subnet ${priv.map((x) => x.name).join(', ')}.`, 'Connect it to public subnets only (they route to the internet gateway).')
      if (!g.out(s, 'ecs', 'asg', 'ec2', 'lambda').length) push('warning', s, `${s.name} does not forward to anything yet.`, 'Connect it to a Fargate service, Auto Scaling group, EC2 instance or Lambda function; until then it answers 503.')
      if (!flag(s, 'https')) push('info', s, `${s.name} serves plain HTTP.`, 'Turn on HTTPS and pass an ACM certificate ARN, or put CloudFront in front of it.')
    }
    if (k === 'rds') {
      twoZones(s, 'an RDS subnet group spans at least two zones', false, true)
      const pub = subs.filter(isPublic)
      if (pub.length) push('error', s, `${s.name} is placed in public subnet ${pub.map((x) => x.name).join(', ')}.`, 'Databases belong in private subnets: connect it to private ones instead.')
      if (!/^\d+(\.\d+)*$/.test(str(s, 'version').trim())) push('error', s, `${s.name}: engine version "${str(s, 'version')}" is not a version number.`, str(s, 'engine') === 'mysql' ? 'Use e.g. 8.0 or 8.4.' : 'Use e.g. 16 or 17.')
      if (!(num(s, 'storageGb', 0) >= 20)) push('error', s, `${s.name}: storage must be at least 20 GB.`)
      if (!/^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(str(s, 'dbName'))) push('error', s, `${s.name}: "${str(s, 'dbName')}" is not a valid database name.`, 'Start with a letter; letters, digits and _ only.')
    }
    if (k === 'redis') {
      if (!subs.length) push('error', s, `${s.name} is not placed in any subnet.`, 'Connect it to private subnets (two zones when it has 2 nodes).')
      if (subs.some(isPublic)) push('error', s, `${s.name} is placed in a public subnet.`, 'Caches belong in private subnets.')
      if (str(s, 'nodes') === '2' && subs.length) twoZones(s, 'automatic failover keeps a replica in another zone', false, true)
    }
    if (k === 'ecs') {
      if (!g.out(s, 'ecs-cluster').length) push('error', s, `${s.name} is not in an ECS cluster.`, g.all('ecs-cluster').length ? `Connect ${s.name} to the cluster.` : 'Add an ECS cluster from the palette and connect the service to it.')
      if (!subs.length) push('error', s, `${s.name} is not placed in any subnet.`, 'Connect it to private subnets (with a NAT gateway) in two zones.')
      else if (subs.every(isPublic)) push('warning', s, `${s.name} runs in public subnets with public IPs.`, 'Put tasks in private subnets with a NAT gateway and let a load balancer take the traffic.')
      if (!g.out(s, 'log-group').length) push('warning', s, `${s.name} has no log group: container output is lost.`, 'Add a CloudWatch log group and connect the service to it.')
      const img = str(s, 'image').trim()
      if (!img) push('error', s, `${s.name}: no container image set.`, 'Enter an image such as public.ecr.aws/nginx/nginx:1.27 or your ECR repository.')
      else if (!/[:@][^/]+$/.test(img) || /:latest$/.test(img)) push('warning', s, `${s.name}: image "${img}" has no fixed version.`, 'Pin a tag or digest so every deploy runs the same thing.')
      const mem = Number(str(s, 'memory'))
      if (!FARGATE[str(s, 'cpu')]?.includes(mem)) push('error', s, `${s.name}: Fargate does not offer ${str(s, 'cpu')} CPU units with ${str(s, 'memory')} MB.`, `For ${str(s, 'cpu')} CPU units use ${(FARGATE[str(s, 'cpu')] ?? [512]).slice(0, 4).join(', ')}… MB.`)
      if (!Number.isInteger(num(s, 'count', -1)) || num(s, 'count', -1) < 0) push('error', s, `${s.name}: the number of tasks must be a whole number ≥ 0.`)
    }
    if (k === 'ec2') {
      if (subs.length !== 1) push('error', s, subs.length ? `${s.name} is connected to ${subs.length} subnets.` : `${s.name} is not placed in a subnet.`, 'An instance lives in exactly one subnet. For several zones use an Auto Scaling group.')
      if (!g.role(s)) push('info', s, `${s.name} has no IAM role.`, 'Connect an IAM role: it adds SSM Session Manager access (no SSH port needed) and lets the instance use AWS services.')
    }
    if (k === 'asg') {
      if (!subs.length) push('error', s, `${s.name} is not placed in any subnet.`, 'Connect it to private subnets in two or more zones.')
      else if (new Set(subs.map((x) => num(x, 'az', 0))).size < 2) push('warning', s, `${s.name} runs in a single Availability Zone.`, 'Connect it to subnets in two zones so one zone failing does not take the app down.')
      const [mn, ds, mx] = [num(s, 'min', -1), num(s, 'desired', -1), num(s, 'max', -1)]
      if (!(mn >= 0 && mn <= ds && ds <= mx && mx >= 1)) push('error', s, `${s.name}: sizes must satisfy 0 ≤ minimum ≤ desired ≤ maximum (maximum ≥ 1).`)
    }
    if (k === 'lambda') {
      if (!g.role(s)) push('error', s, `${s.name} has no IAM role.`, 'Add an IAM role from the palette and connect the function to it: Lambda cannot run without one.')
      const inVpcNeeded = g.out(s, ...LISTENS)
      if (!subs.length && inVpcNeeded.length) push('error', s, `${s.name} is not in the VPC, so it cannot reach ${inVpcNeeded.map((x) => x.name).join(', ')}.`, 'Connect the function to private subnets.')
      if (!(num(s, 'memory', 0) >= 128 && num(s, 'memory', 0) <= 10240)) push('error', s, `${s.name}: memory must be 128–10240 MB.`)
      if (!(num(s, 'timeout', 0) >= 1 && num(s, 'timeout', 0) <= 900)) push('error', s, `${s.name}: timeout must be 1–900 seconds.`)
    }
    if (PLACED.includes(k)) {
      const vpcsUsed = new Set(subs.map((x) => g.vpcOf(x)).filter(Boolean))
      if (vpcsUsed.size > 1) push('error', s, `${s.name} is placed in subnets of different VPCs.`, 'Use subnets of one VPC.')
    }
    // private placement with no way out
    if (is(s, 'ecs', 'ec2', 'asg', 'lambda') && subs.length && subs.every((x) => !isPublic(x) && !g.out(x, 'nat').length)) {
      const needsOut = is(s, 'ecs') || g.out(s, ...NEEDS_IAM).length > 0
      if (needsOut)
        push('warning', s, `${s.name} is in private subnets without a NAT gateway: it cannot reach ${is(s, 'ecs') ? 'the image registry or ' : ''}AWS APIs.`, 'Connect the private subnets to a NAT gateway (or add VPC endpoints yourself).')
    }
    // ---- permissions
    if (COMPUTE.includes(k)) {
      const needIam = g.out(s, ...NEEDS_IAM).filter((t) => !(is(s, 'ecs') && is(t, 'secret')))
      if (needIam.length && !g.role(s) && !is(s, 'lambda'))
        push('error', s, `${s.name} uses ${needIam.map((x) => x.name).join(', ')} but has no IAM role to do it with.`, `Add an IAM role and connect ${s.name} to it; the permissions are generated from the connections.`)
      if (g.out(s, 'iam-role').length > 1) push('error', s, `${s.name} is connected to ${g.out(s, 'iam-role').length} IAM roles.`, 'An app runs as one role: remove the extra connections.')
      for (const e of s.env) {
        const key = e.key.trim()
        if (/pass|secret|token|key/i.test(key) && e.value) push('warning', s, `${s.name}: ${key} is written in plain text in the Terraform code.`, 'Add a Secrets Manager secret and connect the app to it instead.')
      }
      for (const e of s.env) if (e.key.trim() && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(e.key.trim())) push('error', s, `${s.name}: "${e.key}" is not a valid environment variable name.`)
    }
    if (k === 'iam-role' && !g.in(s, ...COMPUTE).length) push('warning', s, `${s.name} is not used by anything.`, 'Connect a Lambda function, Fargate service or EC2 instance to it, or remove it.')
    if (k === 'sg') {
      const port = num(s, 'port', 0)
      const cidr = str(s, 'cidr').trim()
      if (!Number.isInteger(port) || port < 1 || port > 65535) push('error', s, `${s.name}: port ${str(s, 'port')} is not valid.`)
      if (!WORLD.test(cidr) && !parseCidr(cidr)) push('error', s, `${s.name}: "${cidr}" is not a valid IPv4 CIDR.`, 'Use e.g. 203.0.113.0/24 (your office or VPN).')
      if (WORLD.test(cidr) && SENSITIVE_PORTS.has(port)) push('error', s, `${s.name} opens port ${port} to the whole internet.`, 'Admin and database ports must never be open to 0.0.0.0/0: limit the source to your VPN or office range, or use SSM Session Manager.')
      else if (WORLD.test(cidr) && port !== 80 && port !== 443) push('warning', s, `${s.name} opens port ${port} to the whole internet.`, 'Only web ports (80/443) normally need to be public. Limit the source range.')
      if (g.out(s, 'vpc').length !== 1) push('error', s, `${s.name} must be connected to exactly one VPC.`, `Drag from ${s.name} to its VPC.`)
      if (!g.in(s).length) push('warning', s, `${s.name} is not attached to anything.`, 'Connect an app or database to it to attach the rule.')
    }
    if (k === 'cloudfront' && !g.out(s, 'alb', 's3').length) push('error', s, `${s.name} has no origin.`, 'Connect it to a load balancer or an S3 bucket.')
    if (k === 'cloudfront')
      for (const alb of g.out(s, 'alb').filter((x) => flag(x, 'https')))
        push('warning', s, `${s.name} reaches ${alb.name} over HTTP, which ${alb.name} redirects to HTTPS.`, `CloudFront already serves HTTPS to visitors: turn off HTTPS on ${alb.name}, or point the origin at a domain covered by its certificate (not generated).`)
    if (k === 'dns') {
      const targets = g.out(s, 'alb', 'cloudfront')
      if (!targets.length) push('error', s, `${s.name} does not point at anything.`, 'Connect it to a load balancer or CloudFront distribution.')
      else if (targets.length > 1) push('warning', s, `${s.name} points at ${targets.length} targets; only ${targets[0].name} is used.`, 'A record has one alias target: remove the extra connections.')
      if (targets[0] && is(targets[0], 'cloudfront')) push('info', s, `${s.name}: CloudFront only answers for its own domain unless you add yours.`, 'Add the domain to the distribution aliases with an ACM certificate in us-east-1 (not generated).')
      if (/(^|\.)example\.(com|org|net)$/.test(str(s, 'zone'))) push('warning', s, `${s.name}: "${str(s, 'zone')}" is a placeholder domain.`, 'Enter a hosted zone that exists in your Route 53 account.')
    }
    if (k === 'alarm') {
      const watched = g.out(s, ...WATCHABLE)
      if (!watched.length) push('warning', s, `${s.name} does not watch anything.`, 'Connect it to a load balancer, Fargate service, database, function, queue or table.')
      else if (watched.length > 1) push('info', s, `${s.name} watches ${watched[0].name} only.`, 'One alarm watches one metric: add another alarm for each other resource.')
      if (!g.out(s, 'sns').length) push('info', s, `${s.name} notifies nobody.`, 'Connect it to an SNS topic (and subscribe your email or chat to the topic).')
      const kms = g.out(s, 'sns').map((t) => g.kmsOf(t)).find(Boolean)
      if (kms) push('warning', s, `${s.name} publishes to a topic encrypted with ${kms.name}.`, `CloudWatch needs kms:Decrypt / GenerateDataKey in ${kms.name}'s key policy (not generated): add it, or don't encrypt that topic.`)
    }
    if (k === 'sqs') {
      for (const fn of g.out(s, 'lambda'))
        if (num(s, 'visibility', 0) < num(fn, 'timeout', 0))
          push('error', s, `${s.name}'s visibility timeout (${num(s, 'visibility', 0)} s) is shorter than ${fn.name}'s timeout (${num(fn, 'timeout', 0)} s).`, 'AWS rejects this trigger: set the visibility timeout to at least the function timeout (6× is recommended).')
      if (g.kmsOf(s) && g.in(s, 'sns').length) push('warning', s, `${s.name} is encrypted with a customer key and receives from SNS.`, "SNS needs kms:Decrypt / GenerateDataKey in the key's policy (not generated): add it, or use SQS-managed encryption.")
    }
    if (k === 's3' && g.kmsOf(s) && g.in(s, 'cloudfront').length)
      push('warning', s, `${s.name} is encrypted with a customer key and served by CloudFront.`, "CloudFront needs kms:Decrypt in the key's policy (not generated): add it, or use the default S3 encryption.")
    if (k === 'secret' && !flag(s, 'random')) push('info', s, `${s.name} is created empty.`, 'Set its value after apply (aws secretsmanager put-secret-value); apps that read it fail until then.')
    if (k === 'kms' && !g.in(s).length) push('warning', s, `${s.name} is not used by anything.`, 'Connect buckets, queues, tables, databases or secrets to it to encrypt them, or remove it (keys cost money each month).')
    if (k === 'log-group' && !g.in(s).length) push('info', s, `${s.name} is not used by anything.`, 'Connect a Fargate service or Lambda function to it.')
    if (!design.links.some((l) => l.from === s.id || l.to === s.id) && svcs.length > 1) push('info', s, `${s.name} is not connected to anything.`, 'Connect it to what it uses (drag from its right edge), or remove it.')
  }
  if (subnets.length && !vpcs.length) push('error', undefined, 'There are subnets but no VPC.', 'Add a VPC from the palette and connect each subnet to it.')

  // ---- connections
  for (const l of design.links) {
    const a = g.byId.get(l.from)
    const b = g.byId.get(l.to)
    if (!a || !b) continue
    if (linkEffect(a, b)) continue
    const reverse = linkEffect(b, a)
    if (is(a, 'nat') && is(b, 'subnet')) push('error', a, `${a.name} cannot sit in the private subnet ${b.name}.`, 'Connect the NAT gateway to a public subnet.', l.id)
    else if (reverse) push('warning', a, `${a.name} → ${b.name} points the wrong way.`, `Connections mean "uses / sits in": remove it and drag from ${b.name} to ${a.name} instead.`, l.id)
    else push('warning', a, `${a.name} → ${b.name} does nothing in Terraform.`, `${tplOf(a)?.label ?? a.name} and ${tplOf(b)?.label ?? b.name} have no relationship the builder can generate: remove the connection.`, l.id)
  }
  for (const s of svcs.filter((x) => is(x, ...KMS_USERS))) if (g.out(s, 'kms').length > 1) push('warning', s, `${s.name} is connected to several KMS keys; only the first is used.`)

  // ---- round-trip: our own Terraform reader + the viewer's security checks on the generated code
  try {
    const p = buildProject(gen.files)
    for (const e of p.errors) issues.push({ severity: 'error', message: `${e.file} line ${e.line}: ${e.message}` })
    for (const f of runChecks(p))
      if (f.severity !== 'low') issues.push({ severity: 'warning', serviceId: gen.owners?.get(f.nodeId), message: `Security check: ${f.title}.`, fix: f.fix })
  } catch (e) {
    issues.push({ severity: 'error', message: `The generated Terraform could not be read back: ${(e as Error).message}` })
  }

  const order: Record<Severity, number> = { error: 0, warning: 1, info: 2 }
  return issues.sort((a, b) => order[a.severity] - order[b.severity])
}
