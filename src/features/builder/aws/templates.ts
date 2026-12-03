/**
 * Palette of the Terraform (AWS) target. Each component becomes one or more
 * resources in the generated project (see generate.ts); `fields` drive the
 * inspector and `defaults` seed a new component's `props`.
 */
import type { Category } from '../../../core/model/catalog'
import type { PropValue } from '../design'

export type AwsKind =
  | 'vpc' | 'subnet' | 'igw' | 'nat' | 'sg'
  | 'ec2' | 'asg' | 'ecs-cluster' | 'ecs' | 'lambda'
  | 'alb'
  | 'rds' | 'dynamodb' | 'redis' | 's3'
  | 'sqs' | 'sns'
  | 'cloudfront' | 'dns'
  | 'iam-role' | 'kms' | 'secret'
  | 'log-group' | 'alarm'

export const AWS_GROUPS = ['Network', 'Compute', 'Load balancing', 'Data', 'Messaging', 'Edge', 'Security', 'Observability'] as const
export type AwsGroup = (typeof AWS_GROUPS)[number]

export interface Field {
  key: string
  label: string
  type: 'text' | 'number' | 'bool' | 'select'
  options?: { value: string; label: string }[]
  hint?: string
  min?: number
  max?: number
  step?: number
  placeholder?: string
}

export interface AwsTemplate {
  id: string
  kind: AwsKind
  label: string
  group: AwsGroup
  icon: string
  category: Category
  description: string
  /** default component name */
  name: string
  /** the main resource it becomes (shown in the inspector) */
  resource: string
  /** subnets only */
  tier?: 'public' | 'private'
  fields: Field[]
  defaults: Record<string, PropValue>
  /** what connections from / to this component mean, in one sentence */
  connects: string
}

const opts = (...values: string[]) => values.map((value) => ({ value, label: value }))
const AZ_OPTIONS = [
  { value: '0', label: 'AZ 1 (first available zone)' },
  { value: '1', label: 'AZ 2' },
  { value: '2', label: 'AZ 3' },
]
const INSTANCE_TYPES = opts('t3.micro', 't3.small', 't3.medium', 'm6i.large', 'c6i.large')
const LOG_DAYS = opts('7', '14', '30', '90', '365')

export const AWS_TEMPLATES: AwsTemplate[] = [
  // ---------------------------------------------------------------- network
  {
    id: 'aws-vpc', kind: 'vpc', label: 'VPC', group: 'Network', icon: 'Cloud', category: 'network', name: 'main', resource: 'aws_vpc',
    description: 'Your private network in AWS. Subnets, gateways and security groups live inside it. Its default security group is locked down.',
    fields: [{ key: 'cidr', label: 'IP range (CIDR)', type: 'text', hint: 'e.g. 10.0.0.0/16 (/16 to /24)' }],
    defaults: { cidr: '10.0.0.0/16' },
    connects: 'Subnets, internet gateways and custom security groups connect to the VPC they belong to.',
  },
  {
    id: 'aws-subnet-public', kind: 'subnet', tier: 'public', label: 'Public subnet', group: 'Network', icon: 'LayoutGrid', category: 'network', name: 'public', resource: 'aws_subnet',
    description: 'A subnet in one Availability Zone whose traffic to the internet goes through the internet gateway. For load balancers and NAT gateways.',
    fields: [
      { key: 'cidr', label: 'IP range (CIDR)', type: 'text', hint: 'Must be inside the VPC range' },
      { key: 'az', label: 'Availability Zone', type: 'select', options: AZ_OPTIONS },
    ],
    defaults: { cidr: '10.0.1.0/24', az: '0' },
    connects: 'Connect it to its VPC. Load balancers and NAT gateways connect to it to be placed in it.',
  },
  {
    id: 'aws-subnet-private', kind: 'subnet', tier: 'private', label: 'Private subnet', group: 'Network', icon: 'LayoutGrid', category: 'network', name: 'private', resource: 'aws_subnet',
    description: 'A subnet with no route from the internet. Apps, databases and caches go here; connect it to a NAT gateway for outbound internet access.',
    fields: [
      { key: 'cidr', label: 'IP range (CIDR)', type: 'text', hint: 'Must be inside the VPC range' },
      { key: 'az', label: 'Availability Zone', type: 'select', options: AZ_OPTIONS },
    ],
    defaults: { cidr: '10.0.11.0/24', az: '0' },
    connects: 'Connect it to its VPC and (for outbound internet) to a NAT gateway. Apps and databases connect to it to be placed in it.',
  },
  {
    id: 'aws-igw', kind: 'igw', label: 'Internet gateway', group: 'Network', icon: 'Globe', category: 'network', name: 'igw', resource: 'aws_internet_gateway',
    description: 'Connects the VPC to the internet. Public subnets route 0.0.0.0/0 through it.',
    fields: [], defaults: {},
    connects: 'Connect it to its VPC.',
  },
  {
    id: 'aws-nat', kind: 'nat', label: 'NAT gateway', group: 'Network', icon: 'Router', category: 'network', name: 'nat', resource: 'aws_nat_gateway',
    description: 'Lets private subnets reach the internet (image pulls, package updates, AWS APIs) without being reachable from it. Comes with an Elastic IP. Billed per hour.',
    fields: [], defaults: {},
    connects: 'Connect it to the public subnet it sits in; connect private subnets to it.',
  },
  {
    id: 'aws-sg', kind: 'sg', label: 'Security group (custom)', group: 'Network', icon: 'Shield', category: 'security', name: 'admin-access', resource: 'aws_security_group',
    description: 'An extra firewall rule set, e.g. access from your office or VPN. Every app and database already gets its own security group with rules from its connections.',
    fields: [
      { key: 'port', label: 'Port', type: 'number', min: 1, max: 65535, step: 1 },
      { key: 'protocol', label: 'Protocol', type: 'select', options: opts('tcp', 'udp') },
      { key: 'cidr', label: 'Allowed source (CIDR)', type: 'text', hint: 'Who may connect, e.g. your VPN range 10.8.0.0/16' },
    ],
    defaults: { port: 443, protocol: 'tcp', cidr: '10.0.0.0/8' },
    connects: 'Connect it to its VPC. Apps and databases that connect to it get it attached.',
  },
  // ---------------------------------------------------------------- compute
  {
    id: 'aws-ec2', kind: 'ec2', label: 'EC2 instance', group: 'Compute', icon: 'Server', category: 'compute', name: 'server', resource: 'aws_instance',
    description: 'A single virtual machine (Amazon Linux 2023). IMDSv2 only, encrypted disk. With an IAM role it can be reached through SSM Session Manager, no SSH port needed.',
    fields: [
      { key: 'instanceType', label: 'Instance type', type: 'select', options: INSTANCE_TYPES },
      { key: 'port', label: 'App port', type: 'number', min: 1, max: 65535, step: 1, hint: 'Port your app listens on (for load balancers and other apps)' },
      { key: 'diskGb', label: 'Disk (GB)', type: 'number', min: 8, step: 1 },
      { key: 'healthPath', label: 'Health check path', type: 'text', hint: 'Used by a load balancer' },
    ],
    defaults: { instanceType: 't3.micro', port: 8080, diskGb: 20, healthPath: '/' },
    connects: 'Connect it to one subnet, an IAM role, and the things it uses (databases get a security group rule).',
  },
  {
    id: 'aws-asg', kind: 'asg', label: 'Auto Scaling group', group: 'Compute', icon: 'Boxes', category: 'compute', name: 'web', resource: 'aws_autoscaling_group',
    description: 'A fleet of identical EC2 instances from a launch template. Replaces unhealthy instances and spreads them over the subnets you connect.',
    fields: [
      { key: 'instanceType', label: 'Instance type', type: 'select', options: INSTANCE_TYPES },
      { key: 'min', label: 'Minimum', type: 'number', min: 0, step: 1 },
      { key: 'desired', label: 'Desired', type: 'number', min: 0, step: 1 },
      { key: 'max', label: 'Maximum', type: 'number', min: 1, step: 1 },
      { key: 'port', label: 'App port', type: 'number', min: 1, max: 65535, step: 1 },
      { key: 'diskGb', label: 'Disk (GB)', type: 'number', min: 8, step: 1 },
      { key: 'healthPath', label: 'Health check path', type: 'text' },
    ],
    defaults: { instanceType: 't3.small', min: 2, desired: 2, max: 4, port: 8080, diskGb: 20, healthPath: '/' },
    connects: 'Connect it to subnets in two or more zones, an IAM role, and the things it uses. A load balancer connects to it.',
  },
  {
    id: 'aws-ecs-cluster', kind: 'ecs-cluster', label: 'ECS cluster', group: 'Compute', icon: 'Boxes', category: 'container', name: 'cluster', resource: 'aws_ecs_cluster',
    description: 'A group for ECS services. With Fargate there are no servers to manage.',
    fields: [{ key: 'insights', label: 'Container Insights (metrics)', type: 'bool' }],
    defaults: { insights: true },
    connects: 'Fargate services connect to the cluster they run in.',
  },
  {
    id: 'aws-ecs', kind: 'ecs', label: 'Fargate service (ECS)', group: 'Compute', icon: 'Container', category: 'container', name: 'api', resource: 'aws_ecs_service',
    description: 'Runs a container image on Fargate and keeps the desired number of tasks running. Gets a task definition, an execution role and its own security group.',
    fields: [
      { key: 'image', label: 'Container image', type: 'text', hint: 'Pin a version. Becomes a variable so CI can deploy new versions.' },
      { key: 'port', label: 'Container port', type: 'number', min: 1, max: 65535, step: 1 },
      { key: 'count', label: 'Tasks', type: 'number', min: 0, step: 1 },
      { key: 'cpu', label: 'CPU units', type: 'select', options: [{ value: '256', label: '256 (0.25 vCPU)' }, { value: '512', label: '512 (0.5 vCPU)' }, { value: '1024', label: '1024 (1 vCPU)' }, { value: '2048', label: '2048 (2 vCPU)' }, { value: '4096', label: '4096 (4 vCPU)' }] },
      { key: 'memory', label: 'Memory (MB)', type: 'select', options: opts('512', '1024', '2048', '3072', '4096', '8192', '16384') },
      { key: 'healthPath', label: 'Health check path', type: 'text', hint: 'Used by a load balancer' },
    ],
    defaults: { image: 'public.ecr.aws/nginx/nginx:1.27', port: 80, count: 2, cpu: '256', memory: '512', healthPath: '/' },
    connects: 'Connect it to an ECS cluster, subnets, a log group, an IAM role (task role) and what it uses: databases, buckets, queues get env vars, security group rules and IAM permissions.',
  },
  {
    id: 'aws-lambda', kind: 'lambda', label: 'Lambda function', group: 'Compute', icon: 'Zap', category: 'serverless', name: 'fn', resource: 'aws_lambda_function',
    description: 'Runs code on demand, billed per request. A starter handler is generated in src/<name>/ and zipped by Terraform.',
    fields: [
      { key: 'runtime', label: 'Runtime', type: 'select', options: opts('nodejs22.x', 'python3.13') },
      { key: 'memory', label: 'Memory (MB)', type: 'number', min: 128, max: 10240, step: 64 },
      { key: 'timeout', label: 'Timeout (s)', type: 'number', min: 1, max: 900, step: 1 },
    ],
    defaults: { runtime: 'nodejs22.x', memory: 256, timeout: 10 },
    connects: 'Connect it to an IAM role (required) and what it uses. Connect it to private subnets to reach databases in the VPC. A queue or topic connecting to it triggers it.',
  },
  // ---------------------------------------------------------------- load balancing
  {
    id: 'aws-alb', kind: 'alb', label: 'Application Load Balancer', group: 'Load balancing', icon: 'Shuffle', category: 'loadbalancer', name: 'alb', resource: 'aws_lb',
    description: 'Public HTTP(S) entry point. Comes with a listener and one target group per app it forwards to (first app at /, others at /<name>/*).',
    fields: [{ key: 'https', label: 'HTTPS (needs an ACM certificate ARN variable)', type: 'bool' }],
    defaults: { https: false },
    connects: 'Connect it to two or more public subnets in different zones, then to the apps it forwards to (Fargate, Auto Scaling group, EC2, Lambda).',
  },
  // ---------------------------------------------------------------- data
  {
    id: 'aws-rds', kind: 'rds', label: 'RDS database', group: 'Data', icon: 'Database', category: 'database', name: 'db', resource: 'aws_db_instance',
    description: 'Managed PostgreSQL or MySQL. Encrypted, private, 7 days of backups; the master password is generated and kept in Secrets Manager by RDS.',
    fields: [
      { key: 'engine', label: 'Engine', type: 'select', options: [{ value: 'postgres', label: 'PostgreSQL' }, { value: 'mysql', label: 'MySQL' }] },
      { key: 'version', label: 'Engine version', type: 'text', hint: 'Major version, e.g. 16 (PostgreSQL) or 8.0 (MySQL)' },
      { key: 'instanceClass', label: 'Instance class', type: 'select', options: opts('db.t4g.micro', 'db.t4g.small', 'db.t4g.medium', 'db.m7g.large') },
      { key: 'storageGb', label: 'Storage (GB)', type: 'number', min: 20, step: 1 },
      { key: 'dbName', label: 'Database name', type: 'text' },
      { key: 'multiAz', label: 'Multi-AZ (standby in a second zone)', type: 'bool' },
    ],
    defaults: { engine: 'postgres', version: '16', instanceClass: 'db.t4g.micro', storageGb: 20, dbName: 'app', multiAz: false },
    connects: 'Connect it to two or more private subnets in different zones. Apps that connect to it get a security group rule on its port and DB_HOST / DB_PORT / DB_NAME / DB_USER plus the password from Secrets Manager.',
  },
  {
    id: 'aws-dynamodb', kind: 'dynamodb', label: 'DynamoDB table', group: 'Data', icon: 'Database', category: 'database', name: 'table', resource: 'aws_dynamodb_table',
    description: 'Serverless key-value table, pay per request, point-in-time recovery on.',
    fields: [
      { key: 'hashKey', label: 'Partition key', type: 'text' },
      { key: 'hashType', label: 'Key type', type: 'select', options: [{ value: 'S', label: 'String' }, { value: 'N', label: 'Number' }] },
      { key: 'rangeKey', label: 'Sort key (optional)', type: 'text', placeholder: 'none' },
    ],
    defaults: { hashKey: 'id', hashType: 'S', rangeKey: '' },
    connects: 'Apps that connect to it get TABLE_NAME and read/write IAM permissions on this table only.',
  },
  {
    id: 'aws-redis', kind: 'redis', label: 'ElastiCache Redis', group: 'Data', icon: 'Zap', category: 'database', name: 'cache', resource: 'aws_elasticache_replication_group',
    description: 'Managed Redis, encrypted at rest and in transit (clients must use TLS).',
    fields: [
      { key: 'nodeType', label: 'Node type', type: 'select', options: opts('cache.t4g.micro', 'cache.t4g.small', 'cache.t4g.medium', 'cache.m7g.large') },
      { key: 'nodes', label: 'Nodes', type: 'select', options: [{ value: '1', label: '1 (no failover)' }, { value: '2', label: '2 (automatic failover)' }] },
    ],
    defaults: { nodeType: 'cache.t4g.micro', nodes: '1' },
    connects: 'Connect it to private subnets. Apps that connect to it get REDIS_HOST / REDIS_PORT and a security group rule on 6379.',
  },
  {
    id: 'aws-s3', kind: 's3', label: 'S3 bucket', group: 'Data', icon: 'Package', category: 'storage', name: 'assets', resource: 'aws_s3_bucket',
    description: 'Object storage. Public access blocked, encrypted, bucket-owner ACLs only.',
    fields: [{ key: 'versioning', label: 'Versioning (keep old versions)', type: 'bool' }],
    defaults: { versioning: true },
    connects: 'Apps that connect to it get BUCKET_NAME and read/write IAM permissions on it. CloudFront connecting to it serves it privately through origin access control.',
  },
  // ---------------------------------------------------------------- messaging
  {
    id: 'aws-sqs', kind: 'sqs', label: 'SQS queue', group: 'Messaging', icon: 'MessageSquare', category: 'messaging', name: 'jobs', resource: 'aws_sqs_queue',
    description: 'A message queue, encrypted, with an optional dead-letter queue for messages that keep failing.',
    fields: [
      { key: 'visibility', label: 'Visibility timeout (s)', type: 'number', min: 0, max: 43200, step: 1, hint: 'Must be at least the timeout of a Lambda it triggers' },
      { key: 'retentionDays', label: 'Keep messages (days)', type: 'number', min: 1, max: 14, step: 1 },
      { key: 'dlq', label: 'Dead-letter queue (after 5 failed receives)', type: 'bool' },
    ],
    defaults: { visibility: 60, retentionDays: 4, dlq: true },
    connects: 'Apps that connect to it get QUEUE_URL and send/receive permissions. Connect it to a Lambda function to trigger the function for each message.',
  },
  {
    id: 'aws-sns', kind: 'sns', label: 'SNS topic', group: 'Messaging', icon: 'Bell', category: 'messaging', name: 'events', resource: 'aws_sns_topic',
    description: 'Publish/subscribe: one message fans out to every subscriber.',
    fields: [], defaults: {},
    connects: 'Apps that connect to it get TOPIC_ARN and publish permission. Connect it to queues or Lambda functions to subscribe them.',
  },
  // ---------------------------------------------------------------- edge
  {
    id: 'aws-cloudfront', kind: 'cloudfront', label: 'CloudFront CDN', group: 'Edge', icon: 'Globe', category: 'dns', name: 'cdn', resource: 'aws_cloudfront_distribution',
    description: 'Global CDN with HTTPS. The first origin you connect gets /*, others /<name>/*.',
    fields: [{ key: 'priceClass', label: 'Edge locations', type: 'select', options: [{ value: 'PriceClass_100', label: 'North America + Europe' }, { value: 'PriceClass_200', label: '+ Asia, Middle East, Africa' }, { value: 'PriceClass_All', label: 'All' }] }],
    defaults: { priceClass: 'PriceClass_100' },
    connects: 'Connect it to an Application Load Balancer and/or an S3 bucket (its origins).',
  },
  {
    id: 'aws-dns', kind: 'dns', label: 'Route 53 record', group: 'Edge', icon: 'Globe', category: 'dns', name: 'www', resource: 'aws_route53_record',
    description: 'A DNS name in an existing Route 53 hosted zone, as an alias to a load balancer or CloudFront.',
    fields: [
      { key: 'zone', label: 'Hosted zone (domain)', type: 'text', hint: 'Must already exist in Route 53' },
      { key: 'record', label: 'Record name', type: 'text', hint: 'www, api … or @ for the domain itself' },
    ],
    defaults: { zone: 'example.com', record: 'www' },
    connects: 'Connect it to the load balancer or CloudFront distribution it points to.',
  },
  // ---------------------------------------------------------------- security
  {
    id: 'aws-iam-role', kind: 'iam-role', label: 'IAM role', group: 'Security', icon: 'KeyRound', category: 'identity', name: 'app-role', resource: 'aws_iam_role',
    description: 'The identity an app runs as. Trusted by the services that use it; its permissions are generated from what those apps connect to (least privilege, no wildcards).',
    fields: [], defaults: {},
    connects: 'Lambda functions, Fargate services (task role), EC2 instances and Auto Scaling groups connect to the role they run as.',
  },
  {
    id: 'aws-kms', kind: 'kms', label: 'KMS key', group: 'Security', icon: 'Lock', category: 'security', name: 'key', resource: 'aws_kms_key',
    description: 'A customer-managed encryption key with yearly rotation.',
    fields: [{ key: 'deletionDays', label: 'Deletion waiting period (days)', type: 'number', min: 7, max: 30, step: 1 }],
    defaults: { deletionDays: 30 },
    connects: 'Buckets, queues, topics, tables, databases and secrets that connect to it are encrypted with it. Apps that use them get decrypt permission.',
  },
  {
    id: 'aws-secret', kind: 'secret', label: 'Secrets Manager secret', group: 'Security', icon: 'Lock', category: 'security', name: 'api-key', resource: 'aws_secretsmanager_secret',
    description: 'A secret value (API key, token). Optionally filled with a random value by Terraform, which then also sits in the Terraform state.',
    fields: [{ key: 'random', label: 'Generate a random value', type: 'bool', hint: 'Off: create the secret empty and set the value outside Terraform' }],
    defaults: { random: true },
    connects: 'Apps that connect to it can read it (Fargate gets it injected as an env var, others get its ARN and read permission).',
  },
  // ---------------------------------------------------------------- observability
  {
    id: 'aws-log-group', kind: 'log-group', label: 'CloudWatch log group', group: 'Observability', icon: 'FileText', category: 'monitoring', name: 'logs', resource: 'aws_cloudwatch_log_group',
    description: 'Where app logs go, with a retention period so they don\'t pile up forever.',
    fields: [{ key: 'retentionDays', label: 'Keep logs (days)', type: 'select', options: LOG_DAYS }],
    defaults: { retentionDays: '30' },
    connects: 'Fargate services and Lambda functions that connect to it write their logs there.',
  },
  {
    id: 'aws-alarm', kind: 'alarm', label: 'CloudWatch alarm', group: 'Observability', icon: 'Siren', category: 'monitoring', name: 'alarm', resource: 'aws_cloudwatch_metric_alarm',
    description: 'Watches one metric of the resource it connects to (5xx errors, CPU, Lambda errors, queue age …).',
    fields: [
      { key: 'threshold', label: 'Threshold', type: 'number', min: 0, placeholder: 'metric default', hint: 'Empty = a sensible default for the metric' },
      { key: 'periods', label: 'Evaluation periods (minutes)', type: 'number', min: 1, step: 1 },
    ],
    defaults: { periods: 2 },
    connects: 'Connect it to the resource to watch, and to an SNS topic to be notified.',
  },
]

const BY_ID = new Map(AWS_TEMPLATES.map((t) => [t.id, t]))
export const awsTemplate = (id: string): AwsTemplate | undefined => BY_ID.get(id)
export const isAwsTemplate = (id: string) => BY_ID.has(id)
