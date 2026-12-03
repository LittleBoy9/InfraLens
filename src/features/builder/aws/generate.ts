/**
 * Terraform (AWS) generator: a builder design → a small, idiomatic Terraform
 * project split by area (network.tf, security.tf, compute.tf …).
 *
 * Secure defaults everywhere: encrypted storage, S3 public access blocked,
 * private databases, security group rules only between connected tiers,
 * least-privilege IAM from the connections, IMDSv2, no secrets in code
 * (RDS-managed master password, random_password + Secrets Manager).
 */
import type { SourceFile } from '../../../core/model/build'
import type { Design, Generated, Service } from '../design'
import { awsName, envPlan, flag, Graph, is, kindOf, metricOf, num, portOf, str, tfName, isPublic, WATCHABLE, type EnvSource } from './model'
import { block, call, hclFile, list, n, obj, q, tfvars, type Item, type Val } from './hcl'
import type { AwsKind } from './templates'

type Area = 'network' | 'security' | 'compute' | 'lb' | 'storage' | 'messaging' | 'edge' | 'monitoring'
const AREA_FILES: [Area, string, string][] = [
  ['network', 'network.tf', 'Network: VPC, subnets, gateways and routes.'],
  ['security', 'security.tf', 'Security groups (rules follow the connections in the design), IAM roles, KMS keys and secrets.'],
  ['compute', 'compute.tf', 'Compute: EC2, Auto Scaling, ECS on Fargate and Lambda.'],
  ['lb', 'loadbalancer.tf', 'Application Load Balancers, listeners and target groups.'],
  ['storage', 'storage.tf', 'Databases, caches and buckets.'],
  ['messaging', 'messaging.tf', 'Queues, topics and their subscriptions.'],
  ['edge', 'edge.tf', 'CloudFront and Route 53.'],
  ['monitoring', 'monitoring.tf', 'CloudWatch log groups and alarms.'],
]

/** `"${var.project}-<suffix>"` */
const P = (suffix: string) => '"${var.project}-' + suffix + '"'
const MANAGED = (name: string) => q(`arn:aws:iam::aws:policy/${name}`)
const PROJECT_RE = /^[a-z][a-z0-9-]{1,19}$/

/** the default of the `project` variable: the design name made safe for AWS names */
export function projectSlug(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^[^a-z]+|-+$/g, '')
    .slice(0, 20)
    .replace(/-+$/, '')
  return PROJECT_RE.test(s) ? s : 'app'
}

const camel = (s: string) => s.replace(/(^|[_-])([a-z0-9])/g, (_, __, c: string) => c.toUpperCase())

const items = (...xs: Item[]) => xs

/** policy statements, one blank line apart */
const statements = (sts: Statement[]): Item[] =>
  sts.flatMap((st, i): Item[] => [...(i ? ['' as const] : []), block('statement', [['sid', q(st.sid)], ['actions', list(st.actions.map(q))], ['resources', list(st.resources)]])])

interface Statement {
  sid: string
  actions: string[]
  resources: string[]
}

export function generateAws(design: Design): Generated {
  const g = new Graph(design)
  const files: SourceFile[] = []
  const owners = new Map<string, string>()
  const areas = Object.fromEntries(AREA_FILES.map(([a]) => [a, [] as Item[]])) as Record<Area, Item[]>
  const variables: Item[] = []
  const tfvarsLines: [string, string][] = []
  const outputs: Item[] = []
  const providers = new Set<string>(['aws'])
  const shared = new Set<string>()

  // unique Terraform names per component
  const ids = new Map<string, string>()
  const taken = new Set<string>()
  for (const s of design.services) {
    let t = tfName(s.name)
    for (let i = 2; taken.has(t); i++) t = `${tfName(s.name)}_${i}`
    taken.add(t)
    ids.set(s.id, t)
  }
  const id = (s: Service) => ids.get(s.id)!
  const an = (s: Service) => awsName(id(s))

  const add = (area: Area, head: string, body: Item[], owner?: Service, comment?: string) => {
    if (comment) areas[area].push({ comment })
    areas[area].push(block(head, body))
    const m = /^(resource|data) "([^"]+)" "([^"]+)"$/.exec(head)
    if (m && owner) owners.set(m[1] === 'data' ? `data.${m[2]}.${m[3]}` : `${m[2]}.${m[3]}`, owner.id)
  }
  const res = (area: Area, type: string, name: string, body: Item[], owner?: Service, comment?: string) => add(area, `resource "${type}" "${name}"`, body, owner, comment)
  const data = (area: Area, type: string, name: string, body: Item[], owner?: Service) => add(area, `data "${type}" "${name}"`, body, owner)
  const once = (key: string, fn: () => void) => {
    if (!shared.has(key)) {
      shared.add(key)
      fn()
    }
  }
  const tags = (s: Service, extra: [string, Val][] = []): Item => ['tags', obj([['Name', P(an(s))], ...extra])]

  // ---------------------------------------------------------------- references
  const TYPE: Partial<Record<AwsKind, string>> = {
    vpc: 'aws_vpc', subnet: 'aws_subnet', igw: 'aws_internet_gateway', nat: 'aws_nat_gateway', ec2: 'aws_instance', asg: 'aws_autoscaling_group',
    'ecs-cluster': 'aws_ecs_cluster', ecs: 'aws_ecs_service', lambda: 'aws_lambda_function', alb: 'aws_lb', rds: 'aws_db_instance', dynamodb: 'aws_dynamodb_table',
    redis: 'aws_elasticache_replication_group', s3: 'aws_s3_bucket', sqs: 'aws_sqs_queue', sns: 'aws_sns_topic', cloudfront: 'aws_cloudfront_distribution',
    'iam-role': 'aws_iam_role', kms: 'aws_kms_key', secret: 'aws_secretsmanager_secret', 'log-group': 'aws_cloudwatch_log_group', alarm: 'aws_cloudwatch_metric_alarm',
  }
  const ref = (s: Service, attr: string) => `${TYPE[kindOf(s)!]}.${id(s)}.${attr}`
  const sgRef = (s: Service) => `aws_security_group.${id(s)}.id`
  const vpcId = (s: Service): string | undefined => {
    const v = g.vpcOf(s) ?? g.all('vpc')[0]
    return v ? ref(v, 'id') : undefined
  }
  const subnetIds = (s: Service) => list(g.subnets(s).map((x) => ref(x, 'id')))
  /** own security group + custom ones the component connects to */
  const sgList = (s: Service) => list([...(g.hasSg(s) ? [sgRef(s)] : []), ...g.out(s, 'sg').map(sgRef)])
  const kmsArn = (s: Service) => {
    const k = g.kmsOf(s)
    return k ? ref(k, 'arn') : undefined
  }
  const kmsKeyId = (s: Service) => {
    const k = g.kmsOf(s)
    return k ? ref(k, 'id') : undefined
  }

  // ---------------------------------------------------------------- network
  if (g.all('subnet').length)
    once('azs', () => data('network', 'aws_availability_zones', 'available', [['state', '"available"']]))
  for (const v of g.all('vpc')) {
    res('network', 'aws_vpc', id(v), [['cidr_block', q(str(v, 'cidr'))], ['enable_dns_support', 'true'], ['enable_dns_hostnames', 'true'], '', tags(v)], v)
    res('network', 'aws_default_security_group', id(v), [['vpc_id', ref(v, 'id')]], v, 'Strip every rule from the default security group, so nothing uses it by accident.')
  }
  for (const s of g.all('subnet')) {
    const vpc = vpcId(s)
    res(
      'network',
      'aws_subnet',
      id(s),
      [
        ['vpc_id', vpc ?? 'null'],
        ['cidr_block', q(str(s, 'cidr'))],
        ['availability_zone', `data.aws_availability_zones.available.names[${Math.min(2, Math.max(0, Math.round(num(s, 'az', 0))))}]`],
        '',
        tags(s, [['Tier', q(isPublic(s) ? 'public' : 'private')]]),
      ],
      s,
      vpc ? undefined : 'Not connected to a VPC yet: connect this subnet to one in the builder.',
    )
  }
  for (const igw of g.all('igw')) {
    const vpc = g.out(igw, 'vpc')[0]
    res('network', 'aws_internet_gateway', id(igw), [['vpc_id', vpc ? ref(vpc, 'id') : 'null'], '', tags(igw)], igw)
  }
  const igwOf = (vpc: Service | undefined) => (vpc ? g.in(vpc, 'igw')[0] : undefined)
  for (const v of g.all('vpc')) {
    const pubs = g.in(v, 'subnet').filter(isPublic)
    if (!pubs.length) continue
    const igw = igwOf(v)
    res(
      'network',
      'aws_route_table',
      `${id(v)}_public`,
      [['vpc_id', ref(v, 'id')], ...(igw ? items('', block('route', [['cidr_block', '"0.0.0.0/0"'], ['gateway_id', ref(igw, 'id')]])) : []), '', ['tags', obj([['Name', P(`${an(v)}-public`)]])]],
      v,
    )
    for (const s of pubs) res('network', 'aws_route_table_association', id(s), [['subnet_id', ref(s, 'id')], ['route_table_id', `aws_route_table.${id(v)}_public.id`]], s)
  }
  for (const nat of g.all('nat')) {
    const sub = g.out(nat, 'subnet').find(isPublic)
    const igw = igwOf(sub ? g.vpcOf(sub) : undefined)
    res('network', 'aws_eip', id(nat), [['domain', '"vpc"'], '', tags(nat)], nat)
    res(
      'network',
      'aws_nat_gateway',
      id(nat),
      [['allocation_id', `aws_eip.${id(nat)}.id`], ['subnet_id', sub ? ref(sub, 'id') : 'null'], '', tags(nat), ...(igw ? ['' as const, ['depends_on', list([`aws_internet_gateway.${id(igw)}`])] as Item] : [])],
      nat,
    )
  }
  for (const s of g.all('subnet').filter((x) => !isPublic(x))) {
    const v = g.vpcOf(s)
    if (!v) continue
    const nat = g.out(s, 'nat')[0]
    res(
      'network',
      'aws_route_table',
      id(s),
      [['vpc_id', ref(v, 'id')], ...(nat ? items('', block('route', [['cidr_block', '"0.0.0.0/0"'], ['nat_gateway_id', ref(nat, 'id')]])) : []), '', tags(s)],
      s,
      nat ? undefined : 'No NAT gateway connected: this subnet has no route to the internet.',
    )
    res('network', 'aws_route_table_association', id(s), [['subnet_id', ref(s, 'id')], ['route_table_id', `aws_route_table.${id(s)}.id`]], s)
  }

  // ---------------------------------------------------------------- security groups
  for (const s of design.services.filter((x) => g.hasSg(x) || is(x, 'sg'))) {
    const vpc = vpcId(s)
    res(
      'security',
      'aws_security_group',
      id(s),
      [
        ['name_prefix', P(`${an(s)}-`)],
        ['description', q(is(s, 'sg') ? `Custom rules: ${s.name}` : `${s.name} (managed by Terraform)`)],
        ['vpc_id', vpc],
        '',
        tags(s),
        '',
        block('lifecycle', [['create_before_destroy', 'true']]),
      ],
      s,
    )
  }
  const ingress = (name: string, owner: Service, body: Item[]) => res('security', 'aws_vpc_security_group_ingress_rule', name, body, owner)
  const egress = (name: string, owner: Service, body: Item[]) => res('security', 'aws_vpc_security_group_egress_rule', name, body, owner)
  for (const s of g.all('sg')) {
    const port = n(num(s, 'port', 443), 443)
    ingress(id(s), s, [
      ['security_group_id', sgRef(s)],
      ['description', q(`${str(s, 'protocol')} ${port} from ${str(s, 'cidr')}`)],
      ['cidr_ipv4', q(str(s, 'cidr'))],
      ['from_port', port],
      ['to_port', port],
      ['ip_protocol', q(str(s, 'protocol') || 'tcp')],
    ])
  }
  for (const alb of g.all('alb'))
    for (const [suffix, port] of flag(alb, 'https') ? ([['http', 80], ['https', 443]] as const) : ([['http', 80]] as const))
      ingress(`${id(alb)}_${suffix}`, alb, [
        ['security_group_id', sgRef(alb)],
        ['description', q(`${suffix.toUpperCase()} from the internet`)],
        ['cidr_ipv4', '"0.0.0.0/0"'],
        ['from_port', String(port)],
        ['to_port', String(port)],
        ['ip_protocol', '"tcp"'],
      ])
  for (const s of design.services.filter((x) => is(x, 'ec2', 'asg', 'ecs', 'lambda') && g.hasSg(x)))
    egress(`${id(s)}_all`, s, [
      ['security_group_id', sgRef(s)],
      ['description', '"Outbound: AWS APIs, image registries, internet through NAT"'],
      ['cidr_ipv4', '"0.0.0.0/0"'],
      ['ip_protocol', '"-1"'],
    ])
  // tier-to-tier rules: every connection a → b where b listens on a port
  for (const l of design.links) {
    const a = g.byId.get(l.from)
    const b = g.byId.get(l.to)
    if (!a || !b || !g.hasSg(a) || !is(a, 'alb', 'ec2', 'asg', 'ecs', 'lambda') || !is(b, 'ec2', 'asg', 'ecs', 'rds', 'redis')) continue
    const port = String(portOf(b))
    ingress(`${id(b)}_from_${id(a)}`, b, [
      ['security_group_id', sgRef(b)],
      ['description', q(`From ${a.name}`)],
      ['referenced_security_group_id', sgRef(a)],
      ['from_port', port],
      ['to_port', port],
      ['ip_protocol', '"tcp"'],
    ])
    if (is(a, 'alb'))
      egress(`${id(a)}_to_${id(b)}`, a, [
        ['security_group_id', sgRef(a)],
        ['description', q(`To ${b.name}`)],
        ['referenced_security_group_id', sgRef(b)],
        ['from_port', port],
        ['to_port', port],
        ['ip_protocol', '"tcp"'],
      ])
  }

  // ---------------------------------------------------------------- KMS, secrets
  for (const k of g.all('kms')) {
    res('security', 'aws_kms_key', id(k), [['description', q(`${k.name} (Terraform)`)], ['enable_key_rotation', 'true'], ['deletion_window_in_days', n(num(k, 'deletionDays', 30), 30)], '', tags(k)], k)
    res('security', 'aws_kms_alias', id(k), [['name', '"alias/${var.project}-' + an(k) + '"'], ['target_key_id', ref(k, 'key_id')]], k)
  }
  for (const sec of g.all('secret')) {
    res(
      'security',
      'aws_secretsmanager_secret',
      id(sec),
      [['name_prefix', '"${var.project}/' + an(sec) + '-"'], ['description', q(`${sec.name} (Terraform)`)], ['recovery_window_in_days', '7'], ['kms_key_id', kmsKeyId(sec)], '', tags(sec)],
      sec,
    )
    if (flag(sec, 'random')) {
      providers.add('random')
      res('security', 'random_password', id(sec), [['length', '40'], ['special', 'false']], sec, 'The generated value is also stored in the Terraform state: keep the state encrypted and private.')
      res('security', 'aws_secretsmanager_secret_version', id(sec), [['secret_id', ref(sec, 'id')], ['secret_string', `random_password.${id(sec)}.result`]], sec)
    }
  }

  // ---------------------------------------------------------------- IAM
  /** statements an app needs to use `t` (secrets for Fargate go to its execution role instead) */
  const needs = (u: Service, t: Service): Statement[] => {
    const C = camel(id(t))
    const k = g.kmsOf(t)
    const viaKms = (st: Statement[]): Statement[] => (k ? [...st, { sid: `${camel(id(k))}Use`, actions: ['kms:Decrypt', 'kms:GenerateDataKey'], resources: [ref(k, 'arn')] }] : st)
    switch (kindOf(t)) {
      case 's3':
        return viaKms([
          { sid: `${C}List`, actions: ['s3:ListBucket'], resources: [ref(t, 'arn')] },
          { sid: `${C}Objects`, actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'], resources: ['"${' + ref(t, 'arn') + '}/*"'] },
        ])
      case 'sqs':
        return viaKms([{ sid: `${C}Messages`, actions: ['sqs:SendMessage', 'sqs:ReceiveMessage', 'sqs:DeleteMessage', 'sqs:ChangeMessageVisibility', 'sqs:GetQueueAttributes'], resources: [ref(t, 'arn')] }])
      case 'sns':
        return viaKms([{ sid: `${C}Publish`, actions: ['sns:Publish'], resources: [ref(t, 'arn')] }])
      case 'dynamodb':
        return viaKms([
          {
            sid: `${C}ReadWrite`,
            actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:Query', 'dynamodb:BatchGetItem', 'dynamodb:BatchWriteItem', 'dynamodb:ConditionCheckItem'],
            resources: [ref(t, 'arn'), '"${' + ref(t, 'arn') + '}/index/*"'],
          },
        ])
      case 'secret':
        return is(u, 'ecs') ? [] : viaKms([{ sid: `${C}Read`, actions: ['secretsmanager:GetSecretValue'], resources: [ref(t, 'arn')] }])
      case 'rds':
        return is(u, 'ecs') ? [] : viaKms([{ sid: `${C}Password`, actions: ['secretsmanager:GetSecretValue'], resources: [ref(t, 'master_user_secret[0].secret_arn')] }])
      case 'kms':
        return [{ sid: `${C}Use`, actions: ['kms:Decrypt', 'kms:GenerateDataKey'], resources: [ref(t, 'arn')] }]
      case 'log-group':
        return is(u, 'ec2', 'asg') ? [{ sid: `${C}Write`, actions: ['logs:CreateLogStream', 'logs:PutLogEvents', 'logs:DescribeLogStreams'], resources: ['"${' + ref(t, 'arn') + '}:*"'] }] : []
      default:
        return []
    }
  }
  const policyDoc = (name: string, owner: Service, sts: Statement[]) =>
    data(
      'security',
      'aws_iam_policy_document',
      name,
      statements(sts),
      owner,
    )
  const merge = (sts: Statement[]) => {
    const out = new Map<string, Statement>()
    for (const st of sts) if (!out.has(st.sid)) out.set(st.sid, st)
    return [...out.values()]
  }
  const TRUST: Partial<Record<AwsKind, string>> = { lambda: 'lambda.amazonaws.com', ecs: 'ecs-tasks.amazonaws.com', ec2: 'ec2.amazonaws.com', asg: 'ec2.amazonaws.com' }
  for (const r of g.all('iam-role')) {
    const users = g.in(r, 'lambda', 'ecs', 'ec2', 'asg')
    const principals = [...new Set(users.map((u) => TRUST[kindOf(u)!]!))].sort()
    data(
      'security',
      'aws_iam_policy_document',
      `${id(r)}_assume`,
      [block('statement', [['actions', '["sts:AssumeRole"]'], '', block('principals', [['type', '"Service"'], ['identifiers', list((principals.length ? principals : ['ec2.amazonaws.com']).map(q))]])])],
      r,
    )
    res(
      'security',
      'aws_iam_role',
      id(r),
      [['name_prefix', P(`${an(r)}-`)], ['description', q(users.length ? `Used by ${users.map((u) => u.name).join(', ')}` : `${r.name} (not used yet)`)], ['assume_role_policy', `data.aws_iam_policy_document.${id(r)}_assume.json`], '', tags(r)],
      r,
    )
    const sts = merge(
      users.flatMap((u) => [
        ...g.out(u).flatMap((t) => needs(u, t)),
        // a queue that triggers a Lambda: the function's role polls it
        ...(is(u, 'lambda')
          ? g.in(u, 'sqs').flatMap((qu) => {
              const k = g.kmsOf(qu)
              return [
                { sid: `${camel(id(qu))}Consume`, actions: ['sqs:ReceiveMessage', 'sqs:DeleteMessage', 'sqs:GetQueueAttributes'], resources: [ref(qu, 'arn')] },
                ...(k ? [{ sid: `${camel(id(k))}Use`, actions: ['kms:Decrypt', 'kms:GenerateDataKey'], resources: [ref(k, 'arn')] }] : []),
              ]
            })
          : []),
      ]),
    )
    if (sts.length) {
      policyDoc(`${id(r)}_access`, r, sts)
      res('security', 'aws_iam_role_policy', `${id(r)}_access`, [['name', '"access"'], ['role', ref(r, 'id')], ['policy', `data.aws_iam_policy_document.${id(r)}_access.json`]], r, `Least privilege: only what ${r.name}'s users are connected to.`)
    }
    const attach = (suffix: string, policy: string) => res('security', 'aws_iam_role_policy_attachment', `${id(r)}_${suffix}`, [['role', ref(r, 'name')], ['policy_arn', MANAGED(policy)]], r)
    if (users.some((u) => is(u, 'lambda'))) attach('lambda_logs', 'service-role/AWSLambdaBasicExecutionRole')
    if (users.some((u) => is(u, 'lambda') && g.inVpc(u))) attach('lambda_vpc', 'service-role/AWSLambdaVPCAccessExecutionRole')
    if (users.some((u) => is(u, 'ec2', 'asg'))) {
      attach('ssm', 'AmazonSSMManagedInstanceCore')
      res('security', 'aws_iam_instance_profile', id(r), [['name_prefix', P(`${an(r)}-`)], ['role', ref(r, 'name')]], r, 'Lets EC2 instances use the role; SSM Session Manager replaces SSH.')
    }
  }

  // ---------------------------------------------------------------- environment variables
  const ENV_EXPR: Record<EnvSource, (t: Service) => string> = {
    db_host: (t) => ref(t, 'address'),
    db_port: (t) => `tostring(${ref(t, 'port')})`,
    db_name: (t) => q(str(t, 'dbName') || 'app'),
    db_user: (t) => ref(t, 'username'),
    db_password: (t) => '"${' + ref(t, 'master_user_secret[0].secret_arn') + '}:password::"',
    db_secret_arn: (t) => ref(t, 'master_user_secret[0].secret_arn'),
    redis_host: (t) => ref(t, 'primary_endpoint_address'),
    redis_port: () => '"6379"',
    bucket: (t) => ref(t, 'bucket'),
    queue_url: (t) => ref(t, 'url'),
    topic_arn: (t) => ref(t, 'arn'),
    table: (t) => ref(t, 'name'),
    secret_value: (t) => ref(t, 'arn'),
    secret_arn: (t) => ref(t, 'arn'),
  }
  const userEnv = (s: Service) => s.env.filter((e) => e.key.trim()).map((e) => [e.key.trim(), q(e.value)] as [string, string])

  // ---------------------------------------------------------------- compute
  if (g.all('ec2', 'asg').length)
    once('ami', () =>
      data('compute', 'aws_ami', 'al2023', [
        ['most_recent', 'true'],
        ['owners', '["amazon"]'],
        '',
        block('filter', [['name', '"name"'], ['values', '["al2023-ami-2023.*-x86_64"]']]),
      ]),
    )
  const profileOf = (s: Service) => {
    const r = g.role(s)
    return r ? `aws_iam_instance_profile.${id(r)}.name` : undefined
  }
  const metadata = block('metadata_options', [['http_endpoint', '"enabled"'], ['http_tokens', '"required"']])
  for (const s of g.all('ec2')) {
    const sub = g.subnets(s)[0]
    res(
      'compute',
      'aws_instance',
      id(s),
      [
        ['ami', 'data.aws_ami.al2023.id'],
        ['instance_type', q(str(s, 'instanceType'))],
        ['subnet_id', sub ? ref(sub, 'id') : undefined],
        ['vpc_security_group_ids', sgList(s)],
        ['iam_instance_profile', profileOf(s)],
        ['associate_public_ip_address', sub && isPublic(sub) ? 'true' : undefined],
        ['monitoring', 'true'],
        '',
        metadata,
        '',
        block('root_block_device', [['encrypted', 'true'], ['volume_type', '"gp3"'], ['volume_size', n(num(s, 'diskGb', 20), 20)]]),
        '',
        tags(s),
      ],
      s,
    )
  }
  const tgName = (alb: Service, t: Service) => `${id(alb)}_${id(t)}`
  for (const s of g.all('asg')) {
    const albs = g.in(s, 'alb')
    res(
      'compute',
      'aws_launch_template',
      id(s),
      [
        ['name_prefix', P(`${an(s)}-`)],
        ['image_id', 'data.aws_ami.al2023.id'],
        ['instance_type', q(str(s, 'instanceType'))],
        ['vpc_security_group_ids', sgList(s)],
        '',
        ...(profileOf(s) ? items(block('iam_instance_profile', [['name', profileOf(s)]]), '') : []),
        metadata,
        '',
        block('block_device_mappings', [['device_name', '"/dev/xvda"'], '', block('ebs', [['encrypted', 'true'], ['volume_type', '"gp3"'], ['volume_size', n(num(s, 'diskGb', 20), 20)]])]),
        '',
        block('tag_specifications', [['resource_type', '"instance"'], tags(s)]),
      ],
      s,
    )
    res(
      'compute',
      'aws_autoscaling_group',
      id(s),
      [
        ['name_prefix', P(`${an(s)}-`)],
        ['min_size', n(num(s, 'min', 1), 1)],
        ['max_size', n(num(s, 'max', 2), 2)],
        ['desired_capacity', n(num(s, 'desired', 1), 1)],
        ['vpc_zone_identifier', subnetIds(s)],
        ['target_group_arns', albs.length ? list(albs.map((a) => `aws_lb_target_group.${tgName(a, s)}.arn`)) : undefined],
        ['health_check_type', albs.length ? '"ELB"' : '"EC2"'],
        ['health_check_grace_period', '120'],
        '',
        block('launch_template', [['id', `aws_launch_template.${id(s)}.id`], ['version', '"$Latest"']]),
        '',
        block('instance_refresh', [['strategy', '"Rolling"']]),
        '',
        block('tag', [['key', '"Name"'], ['value', P(an(s))], ['propagate_at_launch', 'true']]),
      ],
      s,
    )
  }
  for (const c of g.all('ecs-cluster'))
    res('compute', 'aws_ecs_cluster', id(c), [['name', P(an(c))], '', block('setting', [['name', '"containerInsights"'], ['value', flag(c, 'insights') ? '"enabled"' : '"disabled"']])], c)
  for (const s of g.all('ecs')) {
    once('ecs-trust', () =>
      data('compute', 'aws_iam_policy_document', 'ecs_tasks_trust', [
        block('statement', [['actions', '["sts:AssumeRole"]'], '', block('principals', [['type', '"Service"'], ['identifiers', '["ecs-tasks.amazonaws.com"]']])]),
      ]),
    )
    const plan = envPlan(g, s)
    const secrets = plan.filter((e) => e.secret)
    const execName = `${id(s)}_execution`
    res('compute', 'aws_iam_role', execName, [['name_prefix', P(`${an(s)}-exec-`)], ['description', q(`Lets ECS pull the image, write logs and read secrets for ${s.name}`)], ['assume_role_policy', 'data.aws_iam_policy_document.ecs_tasks_trust.json']], s)
    res('compute', 'aws_iam_role_policy_attachment', execName, [['role', `aws_iam_role.${execName}.name`], ['policy_arn', MANAGED('service-role/AmazonECSTaskExecutionRolePolicy')]], s)
    if (secrets.length) {
      const sts = merge(
        secrets.flatMap((e) => {
          const arn = e.src === 'db_password' ? ref(e.callee, 'master_user_secret[0].secret_arn') : ref(e.callee, 'arn')
          const k = g.kmsOf(e.callee)
          return [
            { sid: `${camel(id(e.callee))}Secret`, actions: ['secretsmanager:GetSecretValue'], resources: [arn] },
            ...(k ? [{ sid: `${camel(id(k))}Decrypt`, actions: ['kms:Decrypt'], resources: [ref(k, 'arn')] }] : []),
          ]
        }),
      )
      data('compute', 'aws_iam_policy_document', `${execName}_secrets`, statements(sts), s)
      res('compute', 'aws_iam_role_policy', `${execName}_secrets`, [['name', '"secrets"'], ['role', `aws_iam_role.${execName}.id`], ['policy', `data.aws_iam_policy_document.${execName}_secrets.json`]], s)
    }
    const role = g.role(s)
    const logs = g.out(s, 'log-group')[0]
    const port = n(portOf(s), 80)
    const env = [...userEnv(s), ...plan.filter((e) => !e.secret).map((e) => [e.key, ENV_EXPR[e.src](e.callee)] as [string, string])]
    const container = obj([
      ['name', q(id(s))],
      ['image', `var.${id(s)}_image`],
      ['essential', 'true'],
      ['portMappings', list([obj([['containerPort', port], ['protocol', '"tcp"']])])],
      ['environment', env.length ? list(env.map(([k, v]) => obj([['name', q(k)], ['value', v]]))) : undefined],
      ['secrets', secrets.length ? list(secrets.map((e) => obj([['name', q(e.key)], ['valueFrom', ENV_EXPR[e.src](e.callee)]]))) : undefined],
      [
        'logConfiguration',
        logs
          ? obj([
              ['logDriver', '"awslogs"'],
              ['options', obj([['awslogs-group', ref(logs, 'name')], ['awslogs-region', 'var.region'], ['awslogs-stream-prefix', q(an(s))]])],
            ])
          : undefined,
      ],
    ])
    res(
      'compute',
      'aws_ecs_task_definition',
      id(s),
      [
        ['family', P(an(s))],
        ['requires_compatibilities', '["FARGATE"]'],
        ['network_mode', '"awsvpc"'],
        ['cpu', q(str(s, 'cpu') || '256')],
        ['memory', q(str(s, 'memory') || '512')],
        ['execution_role_arn', `aws_iam_role.${execName}.arn`],
        ['task_role_arn', role ? ref(role, 'arn') : undefined],
        '',
        block('runtime_platform', [['operating_system_family', '"LINUX"'], ['cpu_architecture', '"X86_64"']]),
        '',
        ['container_definitions', call('jsonencode', list([container]))],
      ],
      s,
    )
    const cluster = g.out(s, 'ecs-cluster')[0]
    const albs = g.in(s, 'alb')
    const subs = g.subnets(s)
    res(
      'compute',
      'aws_ecs_service',
      id(s),
      [
        ['name', q(an(s))],
        ['cluster', cluster ? ref(cluster, 'id') : undefined],
        ['task_definition', `aws_ecs_task_definition.${id(s)}.arn`],
        ['desired_count', n(num(s, 'count', 1), 1)],
        ['launch_type', '"FARGATE"'],
        ['propagate_tags', '"SERVICE"'],
        ['health_check_grace_period_seconds', albs.length ? '30' : undefined],
        '',
        block('network_configuration', [['subnets', subnetIds(s)], ['security_groups', sgList(s)], ['assign_public_ip', subs.length && subs.every(isPublic) ? 'true' : 'false']]),
        '',
        block('deployment_circuit_breaker', [['enable', 'true'], ['rollback', 'true']]),
        ...albs.flatMap((a): Item[] => ['', block('load_balancer', [['target_group_arn', `aws_lb_target_group.${tgName(a, s)}.arn`], ['container_name', q(id(s))], ['container_port', port]])]),
        ...(albs.length ? ['' as const, ['depends_on', list(albs.map((a) => `aws_lb_listener.${id(a)}_${flag(a, 'https') ? 'https' : 'http'}`))] as Item] : []),
      ],
      s,
    )
    variables.push(block(`variable "${id(s)}_image"`, [['description', q(`Container image for ${s.name} (pin a version or digest)`)], ['type', 'string'], ['default', q(str(s, 'image'))]]))
    tfvarsLines.push([`${id(s)}_image`, q(str(s, 'image'))])
  }
  for (const s of g.all('lambda')) {
    providers.add('archive')
    const py = str(s, 'runtime').startsWith('python')
    data('compute', 'archive_file', id(s), [['type', '"zip"'], ['source_dir', '"${path.module}/src/' + id(s) + '"'], ['output_path', '"${path.module}/build/' + id(s) + '.zip"']], s)
    const role = g.role(s)
    const logs = g.out(s, 'log-group')[0]
    const plan = envPlan(g, s)
    const env = [...userEnv(s), ...plan.map((e) => [e.key, ENV_EXPR[e.src](e.callee)] as [string, string])]
    res(
      'compute',
      'aws_lambda_function',
      id(s),
      [
        ['function_name', P(an(s))],
        ['role', role ? ref(role, 'arn') : 'null'],
        ['runtime', q(str(s, 'runtime'))],
        ['handler', py ? '"main.handler"' : '"index.handler"'],
        ['filename', `data.archive_file.${id(s)}.output_path`],
        ['source_code_hash', `data.archive_file.${id(s)}.output_base64sha256`],
        ['memory_size', n(num(s, 'memory', 256), 256)],
        ['timeout', n(num(s, 'timeout', 10), 10)],
        ['architectures', '["arm64"]'],
        ...(env.length ? ['' as const, block('environment', [['variables', obj(env)]])] : []),
        ...(g.inVpc(s) ? ['' as const, block('vpc_config', [['subnet_ids', subnetIds(s)], ['security_group_ids', sgList(s)]])] : []),
        ...(logs ? ['' as const, block('logging_config', [['log_format', '"Text"'], ['log_group', ref(logs, 'name')]])] : []),
        ...(role ? ['' as const, ['depends_on', list([`aws_iam_role_policy_attachment.${id(role)}_lambda_logs`])] as Item] : []),
        '',
        tags(s),
      ],
      s,
      role ? undefined : 'No IAM role connected: connect one in the builder (Lambda cannot run without a role).',
    )
    files.push(
      py
        ? { path: `src/${id(s)}/main.py`, content: `# Starter handler generated by InfraLens: replace with your code.\nimport json\n\n\ndef handler(event, context):\n    print(json.dumps(event))\n    return {"statusCode": 200, "headers": {"content-type": "application/json"}, "body": json.dumps({"ok": True})}\n` }
        : { path: `src/${id(s)}/index.mjs`, content: `// Starter handler generated by InfraLens: replace with your code.\nexport const handler = async (event) => {\n  console.log(JSON.stringify(event))\n  return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ok: true }) }\n}\n` },
    )
  }

  // ---------------------------------------------------------------- load balancers
  for (const alb of g.all('alb')) {
    const https = flag(alb, 'https')
    res(
      'lb',
      'aws_lb',
      id(alb),
      [
        ['name', P(an(alb))],
        ['load_balancer_type', '"application"'],
        ['internal', 'false'],
        ['security_groups', sgList(alb)],
        ['subnets', subnetIds(alb)],
        ['drop_invalid_header_fields', 'true'],
        ['enable_deletion_protection', 'var.deletion_protection'],
        '',
        tags(alb),
      ],
      alb,
    )
    const targets = g.out(alb, 'ecs', 'asg', 'ec2', 'lambda')
    for (const t of targets) {
      const lambda = is(t, 'lambda')
      res(
        'lb',
        'aws_lb_target_group',
        tgName(alb, t),
        [
          ['name', P(`${an(alb)}-${an(t)}`)],
          ['target_type', lambda ? '"lambda"' : is(t, 'ecs') ? '"ip"' : '"instance"'],
          ['port', lambda ? undefined : String(portOf(t))],
          ['protocol', lambda ? undefined : '"HTTP"'],
          ['vpc_id', lambda ? undefined : vpcId(t)],
          ['deregistration_delay', lambda ? undefined : '30'],
          ...(lambda
            ? []
            : [
                '' as const,
                block('health_check', [['path', q(str(t, 'healthPath') || '/')], ['matcher', '"200-399"'], ['interval', '15'], ['timeout', '5'], ['healthy_threshold', '2'], ['unhealthy_threshold', '3']]),
              ]),
          '',
          ['tags', obj([['Name', P(`${an(alb)}-${an(t)}`)]])],
        ],
        alb,
      )
      if (is(t, 'ec2'))
        res('lb', 'aws_lb_target_group_attachment', tgName(alb, t), [['target_group_arn', `aws_lb_target_group.${tgName(alb, t)}.arn`], ['target_id', ref(t, 'id')], ['port', String(portOf(t))]], alb)
      if (lambda) {
        res(
          'lb',
          'aws_lambda_permission',
          tgName(alb, t),
          [['statement_id', q(`AllowALB${camel(id(alb))}`)], ['action', '"lambda:InvokeFunction"'], ['function_name', ref(t, 'function_name')], ['principal', '"elasticloadbalancing.amazonaws.com"'], ['source_arn', `aws_lb_target_group.${tgName(alb, t)}.arn`]],
          alb,
        )
        res(
          'lb',
          'aws_lb_target_group_attachment',
          tgName(alb, t),
          [['target_group_arn', `aws_lb_target_group.${tgName(alb, t)}.arn`], ['target_id', ref(t, 'arn')], '', ['depends_on', list([`aws_lambda_permission.${tgName(alb, t)}`])]],
          alb,
        )
      }
    }
    const forward = targets[0]
      ? block('default_action', [['type', '"forward"'], ['target_group_arn', `aws_lb_target_group.${tgName(alb, targets[0])}.arn`]])
      : block('default_action', [['type', '"fixed-response"'], '', block('fixed_response', [['content_type', '"text/plain"'], ['message_body', '"No app connected yet"'], ['status_code', '"503"']])])
    const listener = `${id(alb)}_${https ? 'https' : 'http'}`
    res('lb', 'aws_lb_listener', `${id(alb)}_http`, [
      ['load_balancer_arn', ref(alb, 'arn')],
      ['port', '80'],
      ['protocol', '"HTTP"'],
      '',
      https ? block('default_action', [['type', '"redirect"'], '', block('redirect', [['port', '"443"'], ['protocol', '"HTTPS"'], ['status_code', '"HTTP_301"']])]) : forward,
    ], alb)
    if (https) {
      res('lb', 'aws_lb_listener', `${id(alb)}_https`, [
        ['load_balancer_arn', ref(alb, 'arn')],
        ['port', '443'],
        ['protocol', '"HTTPS"'],
        ['ssl_policy', '"ELBSecurityPolicy-TLS13-1-2-2021-06"'],
        ['certificate_arn', `var.${id(alb)}_certificate_arn`],
        '',
        forward,
      ], alb)
      variables.push(block(`variable "${id(alb)}_certificate_arn"`, [['description', q(`ARN of an ACM certificate for ${alb.name}'s HTTPS listener (same region)`)], ['type', 'string']]))
      tfvarsLines.push([`${id(alb)}_certificate_arn`, '"arn:aws:acm:eu-west-1:123456789012:certificate/replace-me"'])
    }
    targets.slice(1).forEach((t, i) =>
      res('lb', 'aws_lb_listener_rule', tgName(alb, t), [
        ['listener_arn', `aws_lb_listener.${listener}.arn`],
        ['priority', String(100 + i)],
        '',
        block('action', [['type', '"forward"'], ['target_group_arn', `aws_lb_target_group.${tgName(alb, t)}.arn`]]),
        '',
        block('condition', [block('path_pattern', [['values', list([q(`/${an(t)}/*`)])]])]),
      ], alb),
    )
  }

  // ---------------------------------------------------------------- data
  for (const db of g.all('rds')) {
    const subs = g.subnets(db)
    if (subs.length) res('storage', 'aws_db_subnet_group', id(db), [['name_prefix', P(`${an(db)}-`)], ['subnet_ids', subnetIds(db)], '', tags(db)], db)
    const storage = Math.max(20, num(db, 'storageGb', 20))
    const k = g.kmsOf(db)
    res(
      'storage',
      'aws_db_instance',
      id(db),
      [
        ['identifier', P(an(db))],
        ['engine', q(str(db, 'engine') === 'mysql' ? 'mysql' : 'postgres')],
        ['engine_version', q(str(db, 'version'))],
        ['instance_class', q(str(db, 'instanceClass'))],
        ['allocated_storage', String(storage)],
        ['max_allocated_storage', String(Math.max(100, storage * 2))],
        ['storage_type', '"gp3"'],
        ['storage_encrypted', 'true'],
        ['kms_key_id', k ? ref(k, 'arn') : undefined],
        '',
        ['db_name', q(str(db, 'dbName') || 'app')],
        ['username', '"app"'],
        ['manage_master_user_password', 'true'],
        ['master_user_secret_kms_key_id', k ? ref(k, 'key_id') : undefined],
        '',
        ['db_subnet_group_name', subs.length ? `aws_db_subnet_group.${id(db)}.name` : undefined],
        ['vpc_security_group_ids', sgList(db)],
        ['publicly_accessible', 'false'],
        ['multi_az', flag(db, 'multiAz') ? 'true' : 'false'],
        '',
        ['backup_retention_period', '7'],
        ['copy_tags_to_snapshot', 'true'],
        ['auto_minor_version_upgrade', 'true'],
        ['deletion_protection', 'var.deletion_protection'],
        ['skip_final_snapshot', '!var.deletion_protection'],
        ['final_snapshot_identifier', P(`${an(db)}-final`)],
        '',
        tags(db),
      ],
      db,
      'The master password is generated by RDS and kept in Secrets Manager: it never appears in code or state.',
    )
  }
  for (const t of g.all('dynamodb')) {
    const range = str(t, 'rangeKey').trim()
    res(
      'storage',
      'aws_dynamodb_table',
      id(t),
      [
        ['name', P(an(t))],
        ['billing_mode', '"PAY_PER_REQUEST"'],
        ['hash_key', q(str(t, 'hashKey') || 'id')],
        ['range_key', range ? q(range) : undefined],
        ['deletion_protection_enabled', 'var.deletion_protection'],
        '',
        block('attribute', [['name', q(str(t, 'hashKey') || 'id')], ['type', q(str(t, 'hashType') === 'N' ? 'N' : 'S')]]),
        ...(range ? ['' as const, block('attribute', [['name', q(range)], ['type', '"S"']])] : []),
        '',
        block('point_in_time_recovery', [['enabled', 'true']]),
        '',
        block('server_side_encryption', [['enabled', 'true'], ['kms_key_arn', kmsArn(t)]]),
        '',
        tags(t),
      ],
      t,
    )
  }
  for (const c of g.all('redis')) {
    const subs = g.subnets(c)
    const nodes = str(c, 'nodes') === '2' ? 2 : 1
    if (subs.length) res('storage', 'aws_elasticache_subnet_group', id(c), [['name', P(an(c))], ['subnet_ids', subnetIds(c)]], c)
    res(
      'storage',
      'aws_elasticache_replication_group',
      id(c),
      [
        ['replication_group_id', P(an(c))],
        ['description', q(`${c.name} (Terraform)`)],
        ['engine', '"redis"'],
        ['engine_version', '"7.1"'],
        ['node_type', q(str(c, 'nodeType'))],
        ['num_cache_clusters', String(nodes)],
        ['automatic_failover_enabled', nodes > 1 ? 'true' : 'false'],
        ['multi_az_enabled', nodes > 1 ? 'true' : 'false'],
        ['port', '6379'],
        ['subnet_group_name', subs.length ? `aws_elasticache_subnet_group.${id(c)}.name` : undefined],
        ['security_group_ids', sgList(c)],
        ['at_rest_encryption_enabled', 'true'],
        ['transit_encryption_enabled', 'true'],
        ['kms_key_id', kmsArn(c)],
        '',
        tags(c),
      ],
      c,
    )
  }
  for (const b of g.all('s3')) {
    const k = g.kmsOf(b)
    res('storage', 'aws_s3_bucket', id(b), [['bucket_prefix', P(`${an(b)}-`)], '', tags(b)], b, 'Bucket names are global: Terraform adds a unique suffix to the prefix.')
    res('storage', 'aws_s3_bucket_public_access_block', id(b), [['bucket', ref(b, 'id')], ['block_public_acls', 'true'], ['block_public_policy', 'true'], ['ignore_public_acls', 'true'], ['restrict_public_buckets', 'true']], b)
    res('storage', 'aws_s3_bucket_ownership_controls', id(b), [['bucket', ref(b, 'id')], '', block('rule', [['object_ownership', '"BucketOwnerEnforced"']])], b)
    res(
      'storage',
      'aws_s3_bucket_server_side_encryption_configuration',
      id(b),
      [['bucket', ref(b, 'id')], '', block('rule', [block('apply_server_side_encryption_by_default', [['sse_algorithm', k ? '"aws:kms"' : '"AES256"'], ['kms_master_key_id', k ? ref(k, 'arn') : undefined]]), ['bucket_key_enabled', k ? 'true' : undefined]])],
      b,
    )
    if (flag(b, 'versioning')) res('storage', 'aws_s3_bucket_versioning', id(b), [['bucket', ref(b, 'id')], '', block('versioning_configuration', [['status', '"Enabled"']])], b)
    const cdns = g.in(b, 'cloudfront')
    if (cdns.length) {
      data('storage', 'aws_iam_policy_document', `${id(b)}_cdn`, [
        block('statement', [
          ['sid', '"AllowCloudFrontRead"'],
          ['actions', '["s3:GetObject"]'],
          ['resources', list(['"${' + ref(b, 'arn') + '}/*"'])],
          '',
          block('principals', [['type', '"Service"'], ['identifiers', '["cloudfront.amazonaws.com"]']]),
          '',
          block('condition', [['test', '"StringEquals"'], ['variable', '"AWS:SourceArn"'], ['values', list(cdns.map((c) => ref(c, 'arn')))]]),
        ]),
      ], b)
      res('storage', 'aws_s3_bucket_policy', id(b), [['bucket', ref(b, 'id')], ['policy', `data.aws_iam_policy_document.${id(b)}_cdn.json`], '', ['depends_on', list([`aws_s3_bucket_public_access_block.${id(b)}`])]], b, 'Only CloudFront (through origin access control) may read objects.')
    }
  }

  // ---------------------------------------------------------------- messaging
  for (const qu of g.all('sqs')) {
    const k = g.kmsOf(qu)
    const sse: Item[] = k ? [['kms_master_key_id', ref(k, 'id')]] : [['sqs_managed_sse_enabled', 'true']]
    if (flag(qu, 'dlq')) res('messaging', 'aws_sqs_queue', `${id(qu)}_dlq`, [['name', P(`${an(qu)}-dlq`)], ['message_retention_seconds', '1209600'], ...sse, '', ['tags', obj([['Name', P(`${an(qu)}-dlq`)]])]], qu)
    res(
      'messaging',
      'aws_sqs_queue',
      id(qu),
      [
        ['name', P(an(qu))],
        ['visibility_timeout_seconds', n(num(qu, 'visibility', 60), 60)],
        ['message_retention_seconds', String(Math.round(Math.min(14, Math.max(1, num(qu, 'retentionDays', 4))) * 86400))],
        ...sse,
        ...(flag(qu, 'dlq') ? ['' as const, ['redrive_policy', call('jsonencode', obj([['deadLetterTargetArn', `aws_sqs_queue.${id(qu)}_dlq.arn`], ['maxReceiveCount', '5']]))] as Item] : []),
        '',
        tags(qu),
      ],
      qu,
    )
    for (const fn of g.out(qu, 'lambda'))
      res('messaging', 'aws_lambda_event_source_mapping', `${id(qu)}_${id(fn)}`, [['event_source_arn', ref(qu, 'arn')], ['function_name', ref(fn, 'arn')], ['batch_size', '10'], ['function_response_types', '["ReportBatchItemFailures"]']], qu)
    const topics = g.in(qu, 'sns')
    if (topics.length) {
      data('messaging', 'aws_iam_policy_document', `${id(qu)}_sns`, [
        block('statement', [
          ['sid', '"AllowSNS"'],
          ['actions', '["sqs:SendMessage"]'],
          ['resources', list([ref(qu, 'arn')])],
          '',
          block('principals', [['type', '"Service"'], ['identifiers', '["sns.amazonaws.com"]']]),
          '',
          block('condition', [['test', '"ArnEquals"'], ['variable', '"aws:SourceArn"'], ['values', list(topics.map((t) => ref(t, 'arn')))]]),
        ]),
      ], qu)
      res('messaging', 'aws_sqs_queue_policy', id(qu), [['queue_url', ref(qu, 'id')], ['policy', `data.aws_iam_policy_document.${id(qu)}_sns.json`]], qu)
    }
  }
  for (const t of g.all('sns')) {
    const k = g.kmsOf(t)
    const alarmed = g.in(t, 'alarm').length > 0
    res(
      'messaging',
      'aws_sns_topic',
      id(t),
      [['name', P(an(t))], ['kms_master_key_id', k ? ref(k, 'id') : alarmed ? undefined : '"alias/aws/sns"'], '', tags(t)],
      t,
      !k && alarmed ? 'Not encrypted with the AWS-managed SNS key: CloudWatch alarms cannot publish to topics that use it. Connect a KMS key to encrypt it.' : undefined,
    )
    for (const qu of g.out(t, 'sqs'))
      res('messaging', 'aws_sns_topic_subscription', `${id(t)}_${id(qu)}`, [['topic_arn', ref(t, 'arn')], ['protocol', '"sqs"'], ['endpoint', ref(qu, 'arn')], ['raw_message_delivery', 'true']], t)
    for (const fn of g.out(t, 'lambda')) {
      res('messaging', 'aws_sns_topic_subscription', `${id(t)}_${id(fn)}`, [['topic_arn', ref(t, 'arn')], ['protocol', '"lambda"'], ['endpoint', ref(fn, 'arn')]], t)
      res('messaging', 'aws_lambda_permission', `${id(t)}_${id(fn)}`, [['statement_id', q(`AllowSNS${camel(id(t))}`)], ['action', '"lambda:InvokeFunction"'], ['function_name', ref(fn, 'function_name')], ['principal', '"sns.amazonaws.com"'], ['source_arn', ref(t, 'arn')]], t)
    }
  }

  // ---------------------------------------------------------------- edge
  for (const cdn of g.all('cloudfront')) {
    const origins = g.out(cdn, 'alb', 's3')
    if (!origins.length) {
      areas.edge.push({ comment: `${cdn.name}: connect a load balancer or an S3 bucket to it in the builder to create the distribution.` })
      continue
    }
    for (const o of origins.filter((x) => is(x, 's3')))
      res('edge', 'aws_cloudfront_origin_access_control', `${id(cdn)}_${id(o)}`, [['name', P(`${an(cdn)}-${an(o)}`)], ['origin_access_control_origin_type', '"s3"'], ['signing_behavior', '"always"'], ['signing_protocol', '"sigv4"']], cdn)
    const anyAlb = origins.some((o) => is(o, 'alb'))
    const anyS3 = origins.some((o) => is(o, 's3'))
    if (anyS3) once('cf-optimized', () => data('edge', 'aws_cloudfront_cache_policy', 'caching_optimized', [['name', '"Managed-CachingOptimized"']]))
    if (anyAlb) {
      once('cf-disabled', () => data('edge', 'aws_cloudfront_cache_policy', 'caching_disabled', [['name', '"Managed-CachingDisabled"']]))
      once('cf-viewer', () => data('edge', 'aws_cloudfront_origin_request_policy', 'all_viewer_except_host', [['name', '"Managed-AllViewerExceptHostHeader"']]))
    }
    const behavior = (o: Service, head: string, path?: string) =>
      block(head, [
        ['path_pattern', path ? q(path) : undefined],
        ['target_origin_id', q(id(o))],
        ['viewer_protocol_policy', '"redirect-to-https"'],
        ['allowed_methods', is(o, 'alb') ? '["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]' : '["GET", "HEAD", "OPTIONS"]'],
        ['cached_methods', '["GET", "HEAD"]'],
        ['compress', 'true'],
        ['cache_policy_id', is(o, 'alb') ? 'data.aws_cloudfront_cache_policy.caching_disabled.id' : 'data.aws_cloudfront_cache_policy.caching_optimized.id'],
        ['origin_request_policy_id', is(o, 'alb') ? 'data.aws_cloudfront_origin_request_policy.all_viewer_except_host.id' : undefined],
      ])
    res(
      'edge',
      'aws_cloudfront_distribution',
      id(cdn),
      [
        ['enabled', 'true'],
        ['is_ipv6_enabled', 'true'],
        ['http_version', '"http2and3"'],
        ['comment', P(an(cdn))],
        ['price_class', q(str(cdn, 'priceClass') || 'PriceClass_100')],
        ['default_root_object', is(origins[0], 's3') ? '"index.html"' : undefined],
        ...origins.flatMap((o): Item[] => [
          '',
          block('origin', [
            ['origin_id', q(id(o))],
            ['domain_name', is(o, 'alb') ? ref(o, 'dns_name') : ref(o, 'bucket_regional_domain_name')],
            ['origin_access_control_id', is(o, 's3') ? `aws_cloudfront_origin_access_control.${id(cdn)}_${id(o)}.id` : undefined],
            ...(is(o, 'alb')
              ? [
                  '' as const,
                  block('custom_origin_config', [['http_port', '80'], ['https_port', '443'], ['origin_protocol_policy', '"http-only"'], ['origin_ssl_protocols', '["TLSv1.2"]']]),
                ]
              : []),
          ]),
        ]),
        '',
        behavior(origins[0], 'default_cache_behavior'),
        ...origins.slice(1).flatMap((o): Item[] => ['', behavior(o, 'ordered_cache_behavior', `/${an(o)}/*`)]),
        '',
        block('restrictions', [block('geo_restriction', [['restriction_type', '"none"']])]),
        '',
        block('viewer_certificate', [['cloudfront_default_certificate', 'true']]),
        '',
        tags(cdn),
      ],
      cdn,
    )
  }
  for (const r of g.all('dns')) {
    const target = g.out(r, 'alb', 'cloudfront')[0]
    data('edge', 'aws_route53_zone', id(r), [['name', q(str(r, 'zone'))], ['private_zone', 'false']], r)
    if (!target) {
      areas.edge.push({ comment: `${r.name}: connect it to a load balancer or CloudFront distribution in the builder to create the record.` })
      continue
    }
    const rec = str(r, 'record').trim()
    const cf = is(target, 'cloudfront')
    res(
      'edge',
      'aws_route53_record',
      id(r),
      [
        ['zone_id', `data.aws_route53_zone.${id(r)}.zone_id`],
        ['name', !rec || rec === '@' ? `data.aws_route53_zone.${id(r)}.name` : q(`${rec}.${str(r, 'zone')}`)],
        ['type', '"A"'],
        '',
        block('alias', [['name', cf ? ref(target, 'domain_name') : ref(target, 'dns_name')], ['zone_id', cf ? ref(target, 'hosted_zone_id') : ref(target, 'zone_id')], ['evaluate_target_health', cf ? 'false' : 'true']]),
      ],
      r,
    )
  }

  // ---------------------------------------------------------------- monitoring
  for (const lg of g.all('log-group'))
    res('monitoring', 'aws_cloudwatch_log_group', id(lg), [['name', '"/${var.project}/' + an(lg) + '"'], ['retention_in_days', n(num(lg, 'retentionDays', 30), 30)], '', tags(lg)], lg)
  for (const a of g.all('alarm')) {
    const t = g.out(a, ...WATCHABLE)[0]
    if (!t) {
      areas.monitoring.push({ comment: `${a.name}: connect it to the resource it should watch in the builder to create the alarm.` })
      continue
    }
    const m = metricOf(t)
    const cluster = is(t, 'ecs') ? g.out(t, 'ecs-cluster')[0] : undefined
    const dims: [string, Val | undefined][] =
      kindOf(t) === 'alb' ? [['LoadBalancer', ref(t, 'arn_suffix')]]
      : kindOf(t) === 'lambda' ? [['FunctionName', ref(t, 'function_name')]]
      : kindOf(t) === 'sqs' ? [['QueueName', ref(t, 'name')]]
      : kindOf(t) === 'dynamodb' ? [['TableName', ref(t, 'name')]]
      : kindOf(t) === 'ecs' ? [['ClusterName', cluster ? ref(cluster, 'name') : undefined], ['ServiceName', ref(t, 'name')]]
      : kindOf(t) === 'rds' ? [['DBInstanceIdentifier', ref(t, 'identifier')]]
      : kindOf(t) === 'ec2' ? [['InstanceId', ref(t, 'id')]]
      : [['AutoScalingGroupName', ref(t, 'name')]]
    const topics = g.out(a, 'sns')
    const threshold = a.props?.threshold
    res(
      'monitoring',
      'aws_cloudwatch_metric_alarm',
      id(a),
      [
        ['alarm_name', P(an(a))],
        ['alarm_description', q(`${t.name}: ${m.label}`)],
        ['namespace', q(m.namespace)],
        ['metric_name', q(m.metric)],
        ['statistic', q(m.stat)],
        ['period', '60'],
        ['evaluation_periods', n(num(a, 'periods', 2), 2)],
        ['threshold', n(threshold, m.threshold)],
        ['comparison_operator', q(m.op)],
        ['treat_missing_data', '"notBreaching"'],
        ['dimensions', obj(dims)],
        ['alarm_actions', topics.length ? list(topics.map((x) => ref(x, 'arn'))) : undefined],
        ['ok_actions', topics.length ? list(topics.map((x) => ref(x, 'arn'))) : undefined],
        '',
        tags(a),
      ],
      a,
    )
  }

  // ---------------------------------------------------------------- outputs
  const output = (name: string, value: string, description: string, s: Service, sensitive = false) => {
    outputs.push(block(`output "${name}"`, [['description', q(description)], ['value', value], ['sensitive', sensitive ? 'true' : undefined]]))
    owners.set(`output.${name}`, s.id)
  }
  for (const s of design.services) {
    const k = kindOf(s)
    if (k === 'vpc') output(`${id(s)}_vpc_id`, ref(s, 'id'), `ID of the ${s.name} VPC`, s)
    if (k === 'alb') output(`${id(s)}_url`, (flag(s, 'https') ? '"https://${' : '"http://${') + ref(s, 'dns_name') + '}"', `Public URL of ${s.name}`, s)
    if (k === 'cloudfront' && g.out(s, 'alb', 's3').length) output(`${id(s)}_url`, '"https://${' + ref(s, 'domain_name') + '}"', `CloudFront URL of ${s.name}`, s)
    if (k === 'dns' && g.out(s, 'alb', 'cloudfront').length) output(`${id(s)}_fqdn`, `aws_route53_record.${id(s)}.fqdn`, `DNS name of ${s.name}`, s)
    if (k === 'rds') {
      output(`${id(s)}_endpoint`, ref(s, 'address'), `Hostname of the ${s.name} database (private)`, s)
      output(`${id(s)}_password_secret_arn`, ref(s, 'master_user_secret[0].secret_arn'), `Secrets Manager secret holding ${s.name}'s master password`, s)
    }
    if (k === 'redis') output(`${id(s)}_endpoint`, ref(s, 'primary_endpoint_address'), `Primary endpoint of ${s.name} (TLS)`, s)
    if (k === 's3') output(`${id(s)}_bucket`, ref(s, 'bucket'), `Name of the ${s.name} bucket`, s)
    if (k === 'sqs') output(`${id(s)}_url`, ref(s, 'url'), `URL of the ${s.name} queue`, s)
    if (k === 'sns') output(`${id(s)}_arn`, ref(s, 'arn'), `ARN of the ${s.name} topic`, s)
    if (k === 'dynamodb') output(`${id(s)}_table`, ref(s, 'name'), `Name of the ${s.name} table`, s)
    if (k === 'ecs-cluster') output(`${id(s)}_name`, ref(s, 'name'), `Name of the ${s.name} ECS cluster`, s)
    if (k === 'lambda') output(`${id(s)}_function`, ref(s, 'function_name'), `Name of the ${s.name} function`, s)
    if (k === 'ec2') output(`${id(s)}_instance_id`, ref(s, 'id'), `Instance ID of ${s.name} (connect with: aws ssm start-session --target <id>)`, s)
    if (k === 'secret') output(`${id(s)}_arn`, ref(s, 'arn'), `ARN of the ${s.name} secret`, s)
  }

  // ---------------------------------------------------------------- variables, versions
  const project = projectSlug(design.name)
  const baseVars: Item[] = [
    block('variable "region"', [['description', '"AWS region to deploy into"'], ['type', 'string'], ['default', '"eu-west-1"']]),
    block('variable "project"', [
      ['description', '"Short name used as a prefix for every resource"'],
      ['type', 'string'],
      ['default', q(project)],
      '',
      block('validation', [['condition', 'can(regex("^[a-z][a-z0-9-]{1,19}$", var.project))'], ['error_message', '"Use 2-20 lowercase letters, digits or -, starting with a letter."']]),
    ]),
    block('variable "environment"', [['description', '"Environment name, added as a tag to every resource"'], ['type', 'string'], ['default', '"dev"']]),
    block('variable "deletion_protection"', [['description', '"Protect databases, tables and load balancers from deletion. Set to false only to tear down a test environment."'], ['type', 'bool'], ['default', 'true']]),
  ]
  const PROVIDERS: Record<string, [string, string]> = { aws: ['hashicorp/aws', '~> 6.0'], random: ['hashicorp/random', '~> 3.6'], archive: ['hashicorp/archive', '~> 2.4'] }
  const versions: Item[] = [
    block('terraform', [
      ['required_version', '">= 1.6"'],
      '',
      block('required_providers', [...['aws', 'random', 'archive'].filter((p) => providers.has(p)).map((p): Item => [p, obj([['source', q(PROVIDERS[p][0])], ['version', q(PROVIDERS[p][1])]])])]),
    ]),
    block('provider "aws"', [
      ['region', 'var.region'],
      '',
      block('default_tags', [['tags', obj([['Project', 'var.project'], ['Environment', 'var.environment'], ['ManagedBy', '"terraform"']])]]),
    ]),
  ]

  const out: SourceFile[] = [
    { path: 'versions.tf', content: hclFile(versions, `Generated by InfraLens (Terraform / OpenTofu for AWS).\nRun: terraform init && terraform plan`) },
    { path: 'variables.tf', content: hclFile([...baseVars, ...variables]) },
  ]
  for (const [area, path, header] of AREA_FILES) if (areas[area].length) out.push({ path, content: hclFile(areas[area], header) })
  if (outputs.length) out.push({ path: 'outputs.tf', content: hclFile(outputs) })
  out.push({
    path: 'terraform.tfvars.example',
    content: `# Copy to terraform.tfvars and adjust. Never put secrets here: the generated\n# passwords live in Secrets Manager.\n${tfvars([['region', '"eu-west-1"'], ['project', q(project)], ['environment', '"dev"'], ['deletion_protection', 'true'], ...tfvarsLines])}\n`,
  })
  out.push({ path: '.gitignore', content: '.terraform/\n*.tfstate\n*.tfstate.*\nterraform.tfvars\nbuild/\n' })
  return { files: [...out, ...files], lines: new Map(), owners }

}
