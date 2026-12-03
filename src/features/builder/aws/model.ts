/**
 * Terraform (AWS) design helpers shared by generate, validate and the UI:
 * component kinds, what a connection means, names, new components, the starter.
 */
import { uid, type Design, type PropValue, type Service } from '../design'
import { awsTemplate, type AwsKind, type AwsTemplate } from './templates'

export const tplOf = (s: Service): AwsTemplate | undefined => awsTemplate(s.template)
export const kindOf = (s: Service): AwsKind | undefined => tplOf(s)?.kind

/** a component setting, falling back to the template default */
export function prop(s: Service, key: string): PropValue | undefined {
  const own = s.props?.[key]
  return own !== undefined ? own : tplOf(s)?.defaults[key]
}
export const str = (s: Service, key: string) => {
  const v = prop(s, key)
  return v === undefined ? '' : String(v)
}
export const num = (s: Service, key: string, fallback: number) => {
  const v = prop(s, key)
  const x = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  return Number.isFinite(x) ? x : fallback
}
export const flag = (s: Service, key: string) => prop(s, key) === true

/** Terraform local name: lowercase, `_` instead of anything else */
export function tfName(name: string): string {
  const t = name
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return !t ? 'x' : /^[0-9]/.test(t) ? `r_${t}` : t
}
/** the same name as AWS resource names want it (no underscores) */
export const awsName = (tf: string) => tf.replace(/_/g, '-')

export const COMPUTE: AwsKind[] = ['ec2', 'asg', 'ecs', 'lambda']
/** kinds placed in subnets */
export const PLACED: AwsKind[] = ['ec2', 'asg', 'ecs', 'lambda', 'alb', 'rds', 'redis', 'nat']
/** kinds that accept connections on a port inside the VPC (get an ingress rule per caller) */
export const LISTENS: AwsKind[] = ['ec2', 'asg', 'ecs', 'rds', 'redis']
/** kinds an app needs IAM permissions to use */
export const NEEDS_IAM: AwsKind[] = ['s3', 'sqs', 'sns', 'dynamodb', 'secret', 'kms']
/** encryptable with a customer KMS key */
export const KMS_USERS: AwsKind[] = ['s3', 'sqs', 'sns', 'dynamodb', 'rds', 'secret', 'redis']
/** what an alarm can watch */
export const WATCHABLE: AwsKind[] = ['alb', 'ecs', 'rds', 'lambda', 'sqs', 'ec2', 'asg', 'dynamodb']

export const is = (s: Service | undefined, ...kinds: AwsKind[]) => !!s && kinds.includes(kindOf(s)!)

/** quick lookups over a design's links */
export class Graph {
  readonly design: Design
  readonly byId: Map<string, Service>
  constructor(design: Design) {
    this.design = design
    this.byId = new Map(design.services.map((s) => [s.id, s]))
  }
  /** what `s` connects to (uses), optionally of some kinds */
  out(s: Service, ...kinds: AwsKind[]): Service[] {
    return this.design.links
      .filter((l) => l.from === s.id)
      .map((l) => this.byId.get(l.to))
      .filter((x): x is Service => !!x && (!kinds.length || kinds.includes(kindOf(x)!)))
  }
  /** what connects to `s` */
  in(s: Service, ...kinds: AwsKind[]): Service[] {
    return this.design.links
      .filter((l) => l.to === s.id)
      .map((l) => this.byId.get(l.from))
      .filter((x): x is Service => !!x && (!kinds.length || kinds.includes(kindOf(x)!)))
  }
  all(...kinds: AwsKind[]): Service[] {
    return this.design.services.filter((s) => kinds.includes(kindOf(s)!))
  }
  subnets(s: Service) {
    return this.out(s, 'subnet')
  }
  /** the VPC a component lives in: through its subnets, or its own VPC link */
  vpcOf(s: Service): Service | undefined {
    if (is(s, 'vpc')) return s
    if (is(s, 'subnet', 'igw', 'sg')) return this.out(s, 'vpc')[0]
    for (const sub of this.subnets(s)) {
      const v = this.out(sub, 'vpc')[0]
      if (v) return v
    }
    return undefined
  }
  /** a Lambda is in the VPC only when it is connected to subnets */
  inVpc(s: Service) {
    return !is(s, 'lambda') || this.subnets(s).length > 0
  }
  /** components that get their own security group */
  hasSg(s: Service) {
    return is(s, 'alb', 'ec2', 'asg', 'ecs', 'rds', 'redis') || (is(s, 'lambda') && this.inVpc(s))
  }
  role(s: Service) {
    return this.out(s, 'iam-role')[0]
  }
  kmsOf(s: Service) {
    return is(s, ...KMS_USERS) ? this.out(s, 'kms')[0] : undefined
  }
}

export const isPublic = (s: Service) => tplOf(s)?.tier === 'public'

/** port a component listens on, for security group rules and target groups */
export function portOf(s: Service): number {
  switch (kindOf(s)) {
    case 'rds':
      return str(s, 'engine') === 'mysql' ? 3306 : 5432
    case 'redis':
      return 6379
    default:
      return num(s, 'port', 80)
  }
}

/** what a connection from `a` to `b` turns into, or null when it means nothing in Terraform */
export function linkEffect(a: Service, b: Service): string | null {
  const ka = kindOf(a)
  const kb = kindOf(b)
  if (!ka || !kb) return null
  if (kb === 'vpc' && (ka === 'subnet' || ka === 'igw' || ka === 'sg')) return ka === 'subnet' ? `${a.name} is a subnet of ${b.name}.` : ka === 'igw' ? `${a.name} is attached to ${b.name}.` : `${a.name} is created in ${b.name}.`
  if (ka === 'subnet' && kb === 'nat') return isPublic(a) ? null : `${a.name} sends internet-bound traffic (0.0.0.0/0) through ${b.name}.`
  if (kb === 'subnet') {
    if (ka === 'nat') return isPublic(b) ? `${a.name} sits in ${b.name} (with an Elastic IP).` : null
    if (PLACED.includes(ka)) return `${a.name} is placed in ${b.name}.`
    return null
  }
  if (kb === 'sg') return LISTENS.includes(ka) || COMPUTE.includes(ka) || ka === 'alb' ? `${b.name}'s rule is added to ${a.name} (extra security group).` : null
  if (kb === 'iam-role') return COMPUTE.includes(ka) ? `${a.name} runs as ${b.name}${ka === 'ecs' ? ' (task role)' : ka === 'ec2' || ka === 'asg' ? ' (instance profile)' : ''}; the role gets the permissions ${a.name}'s connections need.` : null
  if (ka === 'ecs' && kb === 'ecs-cluster') return `${a.name} runs in ${b.name}.`
  if (ka === 'alb' && (kb === 'ecs' || kb === 'asg' || kb === 'ec2' || kb === 'lambda'))
    return `${a.name} forwards HTTP traffic to ${b.name} through a target group${kb === 'lambda' ? '' : ` on port ${portOf(b)}, and ${b.name}'s security group allows it`}.`
  if (ka === 'sqs' && kb === 'lambda') return `Each message in ${a.name} invokes ${b.name} (event source mapping).`
  if (ka === 'sns' && (kb === 'sqs' || kb === 'lambda')) return `${b.name} is subscribed to ${a.name}.`
  if (kb === 'kms' && KMS_USERS.includes(ka)) return `${a.name} is encrypted with ${b.name}.`
  if (ka === 'cloudfront' && (kb === 'alb' || kb === 's3')) return `${b.name} is an origin of ${a.name}${kb === 's3' ? ' (private, through origin access control)' : ''}.`
  if (ka === 'dns' && (kb === 'alb' || kb === 'cloudfront')) return `${a.name} is an alias record pointing at ${b.name}.`
  if (ka === 'alarm' && WATCHABLE.includes(kb)) return `${a.name} watches ${b.name} (${metricOf(b).label}).`
  if (ka === 'alarm' && kb === 'sns') return `${a.name} notifies ${b.name} when it fires.`
  if (COMPUTE.includes(ka)) {
    if (kb === 'log-group') return ka === 'ecs' || ka === 'lambda' ? `${a.name} writes its logs to ${b.name}.` : `${a.name} may write logs to ${b.name} (IAM permission).`
    if (LISTENS.includes(kb)) return `${b.name}'s security group allows ${a.name} on port ${portOf(b)}${kb === 'rds' || kb === 'redis' ? `; ${a.name} gets ${kb === 'rds' ? 'DB_HOST, DB_PORT, DB_NAME, DB_USER and the password' : 'REDIS_HOST and REDIS_PORT'}` : ''}.`
    if (NEEDS_IAM.includes(kb)) return `${a.name} gets ${ENV_KEY[kb] ? `${ENV_KEY[kb]} and ` : ''}IAM permissions on ${b.name}.`
  }
  return null
}

const ENV_KEY: Partial<Record<AwsKind, string>> = { s3: 'BUCKET_NAME', sqs: 'QUEUE_URL', sns: 'TOPIC_ARN', dynamodb: 'TABLE_NAME', secret: 'the secret' }

/** what an alarm on a component measures */
export function metricOf(s: Service): { label: string; namespace: string; metric: string; stat: string; threshold: number; op: string } {
  switch (kindOf(s)) {
    case 'alb':
      return { label: 'load balancer 5xx errors per minute', namespace: 'AWS/ApplicationELB', metric: 'HTTPCode_ELB_5XX_Count', stat: 'Sum', threshold: 10, op: 'GreaterThanOrEqualToThreshold' }
    case 'lambda':
      return { label: 'errors per minute', namespace: 'AWS/Lambda', metric: 'Errors', stat: 'Sum', threshold: 1, op: 'GreaterThanOrEqualToThreshold' }
    case 'sqs':
      return { label: 'age of the oldest message, seconds', namespace: 'AWS/SQS', metric: 'ApproximateAgeOfOldestMessage', stat: 'Maximum', threshold: 300, op: 'GreaterThanOrEqualToThreshold' }
    case 'dynamodb':
      return { label: 'throttled requests per minute', namespace: 'AWS/DynamoDB', metric: 'ThrottledRequests', stat: 'Sum', threshold: 1, op: 'GreaterThanOrEqualToThreshold' }
    case 'ecs':
      return { label: 'CPU %', namespace: 'AWS/ECS', metric: 'CPUUtilization', stat: 'Average', threshold: 80, op: 'GreaterThanOrEqualToThreshold' }
    case 'rds':
      return { label: 'CPU %', namespace: 'AWS/RDS', metric: 'CPUUtilization', stat: 'Average', threshold: 80, op: 'GreaterThanOrEqualToThreshold' }
    default:
      return { label: 'CPU %', namespace: 'AWS/EC2', metric: 'CPUUtilization', stat: 'Average', threshold: 80, op: 'GreaterThanOrEqualToThreshold' }
  }
}

/** one-line summary shown on the canvas card */
export function awsSummary(s: Service): string {
  switch (kindOf(s)) {
    case 'vpc':
      return str(s, 'cidr')
    case 'subnet':
      return `${str(s, 'cidr')} · AZ ${num(s, 'az', 0) + 1}`
    case 'igw':
      return 'internet gateway'
    case 'nat':
      return 'NAT gateway + Elastic IP'
    case 'sg':
      return `${str(s, 'protocol')} ${str(s, 'port')} from ${str(s, 'cidr')}`
    case 'ec2':
      return str(s, 'instanceType')
    case 'asg':
      return `${str(s, 'instanceType')} · ${str(s, 'min')}–${str(s, 'max')}`
    case 'ecs-cluster':
      return 'ECS · Fargate'
    case 'ecs':
      return str(s, 'image') || 'no image'
    case 'lambda':
      return str(s, 'runtime')
    case 'alb':
      return flag(s, 'https') ? 'HTTPS :443' : 'HTTP :80'
    case 'rds':
      return `${str(s, 'engine') === 'mysql' ? 'MySQL' : 'PostgreSQL'} ${str(s, 'version')} · ${str(s, 'instanceClass')}`
    case 'dynamodb':
      return `key ${str(s, 'hashKey')}${str(s, 'rangeKey') ? ` + ${str(s, 'rangeKey')}` : ''}`
    case 'redis':
      return str(s, 'nodeType')
    case 's3':
      return flag(s, 'versioning') ? 'versioned bucket' : 'bucket'
    case 'sqs':
      return flag(s, 'dlq') ? 'queue + dead-letter queue' : 'queue'
    case 'sns':
      return 'topic'
    case 'cloudfront':
      return 'CDN · HTTPS'
    case 'dns': {
      const r = str(s, 'record')
      return r && r !== '@' ? `${r}.${str(s, 'zone')}` : str(s, 'zone')
    }
    case 'iam-role':
      return 'IAM role'
    case 'kms':
      return 'rotating key'
    case 'secret':
      return flag(s, 'random') ? 'random value' : 'value set outside'
    case 'log-group':
      return `${str(s, 'retentionDays')} days`
    case 'alarm':
      return 'metric alarm'
    default:
      return ''
  }
}

/** number badge on the card (tasks / instances) */
export function awsCount(s: Service): number | undefined {
  if (is(s, 'ecs')) return num(s, 'count', 1)
  if (is(s, 'asg')) return num(s, 'desired', 1)
  return undefined
}

// ---------------------------------------------------------------- creating components

/** first free /24 in 10.0.x.0, from `start` */
function freeCidr(existing: Service[], start: number): string {
  const used = new Set(existing.filter((s) => is(s, 'subnet')).map((s) => str(s, 'cidr')))
  for (let x = start; x < 255; x++) if (!used.has(`10.0.${x}.0/24`)) return `10.0.${x}.0/24`
  return `10.0.${start}.0/24`
}

export function newAwsService(templateId: string, existing: Service[], x: number, y: number): Service {
  const t = awsTemplate(templateId)
  if (!t) throw new Error(`unknown AWS component ${templateId}`)
  let name = t.name
  for (let i = 2; existing.some((s) => s.name === name); i++) name = `${t.name}${i}`
  const props: Record<string, PropValue> = { ...t.defaults }
  if (t.kind === 'subnet') {
    props.cidr = freeCidr(existing, t.tier === 'public' ? 1 : 11)
    props.az = String(existing.filter((s) => tplOf(s)?.id === t.id).length % 2)
  }
  return {
    id: uid(),
    name,
    template: t.id,
    // Compose-only fields stay inert for AWS components (shared shape: canvas, undo, share links)
    image: '',
    build: false,
    replicas: 1,
    env: [],
    volume: false,
    healthcheck: false,
    capacity: 1,
    latencyMs: 1,
    props,
    x,
    y,
  }
}

/** the "AWS web app starter": VPC with 2 public + 2 private subnets, ALB → Fargate → RDS / S3, logs */
export function awsStarterDesign(): Design {
  const d: Design = { target: 'aws', name: 'my-app', services: [], links: [], secrets: {} }
  const add = (templateId: string, name: string, x: number, y: number, props: Record<string, PropValue> = {}) => {
    const s = newAwsService(templateId, d.services, x, y)
    s.name = name
    s.props = { ...s.props, ...props }
    d.services.push(s)
    return s
  }
  const alb = add('aws-alb', 'alb', 0, 160)
  const cluster = add('aws-ecs-cluster', 'cluster', 280, 20)
  const api = add('aws-ecs', 'api', 280, 160)
  const role = add('aws-iam-role', 'app-role', 280, 300)
  const db = add('aws-rds', 'db', 560, 60)
  const assets = add('aws-s3', 'assets', 560, 190)
  const logs = add('aws-log-group', 'logs', 560, 320)
  const pubA = add('aws-subnet-public', 'public-a', 840, -60, { cidr: '10.0.1.0/24', az: '0' })
  const pubB = add('aws-subnet-public', 'public-b', 840, 45, { cidr: '10.0.2.0/24', az: '1' })
  const privA = add('aws-subnet-private', 'private-a', 840, 175, { cidr: '10.0.11.0/24', az: '0' })
  const privB = add('aws-subnet-private', 'private-b', 840, 280, { cidr: '10.0.12.0/24', az: '1' })
  const nat = add('aws-nat', 'nat', 1120, 230)
  const igw = add('aws-igw', 'igw', 1120, -60)
  const vpc = add('aws-vpc', 'main', 1400, 110)
  const link = (a: Service, b: Service) => d.links.push({ id: uid(), from: a.id, to: b.id, waitHealthy: false, calls: 1 })
  link(alb, api)
  link(alb, pubA)
  link(alb, pubB)
  link(api, cluster)
  link(api, role)
  link(api, db)
  link(api, assets)
  link(api, logs)
  link(api, privA)
  link(api, privB)
  link(db, privA)
  link(db, privB)
  link(privA, nat)
  link(privB, nat)
  link(nat, pubA)
  for (const s of [pubA, pubB, privA, privB]) link(s, vpc)
  link(igw, vpc)
  return d
}

// ---------------------------------------------------------------- environment variables from connections

export type EnvSource =
  | 'db_host' | 'db_port' | 'db_name' | 'db_user' | 'db_password' | 'db_secret_arn'
  | 'redis_host' | 'redis_port' | 'bucket' | 'queue_url' | 'topic_arn' | 'table' | 'secret_value' | 'secret_arn'

export interface PlannedEnv {
  key: string
  callee: Service
  src: EnvSource
  /** injected from Secrets Manager by ECS (`secrets`), never a plain value */
  secret: boolean
}

const envPrefix = (s: Service) => s.name.toUpperCase().replace(/[^A-Z0-9]/g, '_')

/**
 * Variables a Fargate service or Lambda function gets from its connections. Keys a user
 * already set, or another connection already took, get the callee's name as a prefix
 * (two databases → DB_HOST, ANALYTICS_DB_HOST).
 */
export function envPlan(g: Graph, s: Service): PlannedEnv[] {
  if (!is(s, 'ecs', 'lambda')) return []
  const ecs = is(s, 'ecs')
  const seen = new Set(s.env.map((e) => e.key.trim()))
  const out: PlannedEnv[] = []
  for (const t of g.out(s)) {
    let base: [string, EnvSource, boolean][]
    switch (kindOf(t)) {
      case 'rds':
        base = [['DB_HOST', 'db_host', false], ['DB_PORT', 'db_port', false], ['DB_NAME', 'db_name', false], ['DB_USER', 'db_user', false], ecs ? ['DB_PASSWORD', 'db_password', true] : ['DB_SECRET_ARN', 'db_secret_arn', false]]
        break
      case 'redis':
        base = [['REDIS_HOST', 'redis_host', false], ['REDIS_PORT', 'redis_port', false]]
        break
      case 's3':
        base = [['BUCKET_NAME', 'bucket', false]]
        break
      case 'sqs':
        base = [['QUEUE_URL', 'queue_url', false]]
        break
      case 'sns':
        base = [['TOPIC_ARN', 'topic_arn', false]]
        break
      case 'dynamodb':
        base = [['TABLE_NAME', 'table', false]]
        break
      case 'secret':
        base = ecs ? [[envPrefix(t), 'secret_value', true]] : [[`${envPrefix(t)}_SECRET_ARN`, 'secret_arn', false]]
        break
      default:
        continue
    }
    const clash = base.some(([k]) => seen.has(k))
    for (const [k, src, secret] of base) {
      // secret variables are already named after the secret
      const key = clash && !is(t, 'secret') ? `${envPrefix(t)}_${k}` : k
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ key, callee: t, src, secret })
    }
  }
  return out
}
