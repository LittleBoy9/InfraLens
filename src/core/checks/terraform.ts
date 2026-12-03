/**
 * Terraform / OpenTofu checks (AWS, Azure, GCP common cases).
 *
 * A rule only fires on values the code itself fixes: literals, plus expressions the
 * adapter could fold to a constant (`HclAttribute.constValue`: locals, functions of
 * literals, a child module's argument). Root variables are never folded — a default or
 * .tfvars value can be overridden with -var / TF_VAR_ at apply time — so
 * `cidr_blocks = var.allowed` or `storage_encrypted = var.enc` are never flagged, and
 * neither is anything depending on count.index / each, resources or data sources.
 * Hard-coded secret rules stay literal-only (the secret must be written on that line).
 */
import { literalValue, type HclAttribute, type HclBlock } from '../parser/hcl'
import type { InfraNode, Project } from '../model/build'
import type { Hit, Rule, Severity } from './types'
import { isSecretLiteral, isSecretName } from './secrets'

interface Body {
  attributes: HclAttribute[]
  blocks: HclBlock[]
}

const attr = (b: Body, name: string) => b.attributes.find((a) => a.name === name)
/** the expression, or its folded constant when the adapter found one */
const val = (a: HclAttribute | undefined) => a && (a.constValue ?? a.expr)
const lit = (b: Body, name: string) => {
  const a = attr(b, name)
  return a ? literalValue(val(a)!) : undefined
}
const kids = (b: Body, type: string) => b.blocks.filter((x) => x.type === type)
const lineOf = (b: Body & { line?: number }, name: string) => attr(b, name)?.line ?? b.line

/** every literal string in an expression (`["a", var.b, "c"]` → a, c); interpolated strings are skipped */
export function strings(expr: string | undefined): string[] {
  if (!expr) return []
  return [...expr.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]).filter((s) => !s.includes('${'))
}
/** the expression is exactly one quoted string with no interpolation */
const quoted = (expr: string | undefined) => (expr && /^\s*"/.test(expr) ? literalValue(expr) : undefined)

const resources = (p: Project, ...types: string[]) => {
  const set = new Set(types)
  return [...p.nodes.values()].filter((n) => n.format === 'terraform' && n.kind === 'resource' && set.has(n.type))
}
const hasType = (p: Project, type: string) => [...p.nodes.values()].some((n) => n.format === 'terraform' && n.type === type)
/** the resource a helper resource (acl, firewall rule…) points at, else the helper itself */
const owner = (p: Project, n: InfraNode, types: RegExp) => n.deps.map((d) => p.nodes.get(d.target)).find((t) => t && t.kind === 'resource' && types.test(t.type))?.id ?? n.id

// ------------------------------------------------------------------ ports

const SENSITIVE_PORTS: [number, string][] = [
  [22, 'SSH'], [3389, 'RDP'], [23, 'Telnet'], [21, 'FTP'], [445, 'SMB'], [135, 'RPC'], [139, 'NetBIOS'], [5985, 'WinRM'], [5986, 'WinRM'],
  [3306, 'MySQL'], [5432, 'PostgreSQL'], [1433, 'SQL Server'], [1521, 'Oracle'], [27017, 'MongoDB'], [6379, 'Redis'],
  [9200, 'Elasticsearch'], [5984, 'CouchDB'], [11211, 'Memcached'], [9042, 'Cassandra'], [2375, 'Docker API'], [2376, 'Docker API'],
  [6443, 'Kubernetes API'], [2379, 'etcd'], [9092, 'Kafka'], [5601, 'Kibana'],
]
const WEB_PORTS = new Set([80, 443])
const WORLD = new Set(['0.0.0.0/0', '::/0', '0.0.0.0', '*', 'internet', 'any'])
const isWorld = (s: string) => WORLD.has(s.trim().toLowerCase())

export interface PortRisk {
  severity: Severity
  label: string
}

/** how bad is opening ports from..to to the whole internet? null = only web ports */
export function portRisk(from: number, to: number): PortRisk | null {
  if (from > to) [from, to] = [to, from]
  if (from <= 1 && to >= 65535) return { severity: 'high', label: 'all ports' }
  const hits = SENSITIVE_PORTS.filter(([p]) => p >= from && p <= to)
  if (hits.length) {
    const names = hits.slice(0, 3).map(([p, n]) => `${n} (${p})`)
    return { severity: 'high', label: names.join(', ') + (hits.length > 3 ? ` and ${hits.length - 3} more` : '') }
  }
  if (from === to && WEB_PORTS.has(from)) return null
  return { severity: 'medium', label: from === to ? `port ${from}` : `ports ${from}-${to}` }
}

const worst = (risks: (PortRisk | null)[]): PortRisk | null => {
  const r = risks.filter((x): x is PortRisk => !!x)
  if (!r.length) return null
  const sev = r.some((x) => x.severity === 'high') ? 'high' : 'medium'
  return { severity: sev, label: r.filter((x) => x.severity === sev).map((x) => x.label).join(', ') }
}

const num = (v: string | undefined) => (v !== undefined && /^-?\d+$/.test(v) ? Number(v) : undefined)
const NO_PORTS = /^(icmp|icmpv6|1|58|esp|ah|gre)$/i
const ALL_PROTO = /^(-1|all|\*)$/i

/** "22", "1000-2000", "*" → [from, to] */
function parseRange(s: string): [number, number] | undefined {
  const t = s.trim()
  if (t === '*') return [0, 65535]
  const m = /^(\d+)(?:-(\d+))?$/.exec(t)
  return m ? [Number(m[1]), Number(m[2] ?? m[1])] : undefined
}

/** AWS style: protocol + literal from/to ports */
function awsRisk(protocol: string | undefined, from: string | undefined, to: string | undefined): PortRisk | null {
  if (protocol && NO_PORTS.test(protocol)) return null
  if (protocol && ALL_PROTO.test(protocol)) return portRisk(0, 65535)
  const f = num(from)
  const t = num(to)
  if (f === undefined || t === undefined) return null // computed ports: not flagged
  return portRisk(f, t)
}

const FIX_INGRESS: Record<string, string> = {
  aws: 'Limit the source to a known range, e.g. cidr_blocks = ["203.0.113.0/24"] (your VPN or office), or close the port and reach machines through SSM Session Manager or a bastion.',
  azurerm: 'Set source_address_prefix to a known range (e.g. "203.0.113.0/24" or "VirtualNetwork") instead of "*" / "Internet", or use Azure Bastion for SSH/RDP.',
  google: 'Narrow source_ranges, e.g. ["35.235.240.0/20"] to allow only Identity-Aware Proxy TCP forwarding, or your VPN range.',
}

function openIngress(p: Project): Hit[] {
  const hits: Hit[] = []
  const add = (n: InfraNode, line: number, risk: PortRisk | null, provider: string) => {
    if (!risk) return
    hits.push({
      nodeId: n.id,
      line,
      severity: risk.severity,
      title: `${risk.label[0].toUpperCase()}${risk.label.slice(1)} open to the internet`,
      why: `Anyone on the internet (0.0.0.0/0) can connect to ${risk.label}. ${risk.severity === 'high' ? 'Admin and database ports are found by scanners within minutes and then brute-forced or exploited.' : 'Only web ports (80/443) normally need to be public; everything else widens the attack surface.'}`,
      fix: FIX_INGRESS[provider],
    })
  }
  // AWS
  for (const n of resources(p, 'aws_security_group'))
    for (const b of kids(n, 'ingress')) {
      const cidrs = [...strings(val(attr(b, 'cidr_blocks'))), ...strings(val(attr(b, 'ipv6_cidr_blocks')))]
      if (cidrs.some(isWorld)) add(n, b.line, awsRisk(lit(b, 'protocol'), lit(b, 'from_port'), lit(b, 'to_port')), 'aws')
    }
  for (const n of resources(p, 'aws_security_group_rule')) {
    if (lit(n, 'type') !== 'ingress') continue
    const cidrs = [...strings(val(attr(n, 'cidr_blocks'))), ...strings(val(attr(n, 'ipv6_cidr_blocks')))]
    if (cidrs.some(isWorld)) add(n, n.line, awsRisk(lit(n, 'protocol'), lit(n, 'from_port'), lit(n, 'to_port')), 'aws')
  }
  for (const n of resources(p, 'aws_vpc_security_group_ingress_rule')) {
    const c = [lit(n, 'cidr_ipv4'), lit(n, 'cidr_ipv6')].filter((x): x is string => !!x)
    if (c.some(isWorld)) add(n, n.line, awsRisk(lit(n, 'ip_protocol'), lit(n, 'from_port'), lit(n, 'to_port')), 'aws')
  }
  // Azure: inline security_rule blocks and standalone rules
  const azureRule = (n: InfraNode, r: Body & { line: number }) => {
    if (lit(r, 'direction')?.toLowerCase() !== 'inbound' || lit(r, 'access')?.toLowerCase() !== 'allow') return
    const proto = lit(r, 'protocol')
    if (proto && NO_PORTS.test(proto)) return
    const src = [lit(r, 'source_address_prefix'), ...strings(val(attr(r, 'source_address_prefixes')))].filter((x): x is string => !!x)
    if (!src.some(isWorld)) return
    const ranges = [lit(r, 'destination_port_range'), ...strings(val(attr(r, 'destination_port_ranges')))].filter((x): x is string => !!x).map(parseRange)
    add(n, r.line, worst(ranges.map((x) => (x ? portRisk(x[0], x[1]) : null))), 'azurerm')
  }
  for (const n of resources(p, 'azurerm_network_security_group')) for (const b of kids(n, 'security_rule')) azureRule(n, b)
  for (const n of resources(p, 'azurerm_network_security_rule')) azureRule(n, n)
  // GCP
  for (const n of resources(p, 'google_compute_firewall')) {
    if ((lit(n, 'direction') ?? 'INGRESS').toUpperCase() !== 'INGRESS' || lit(n, 'disabled') === 'true') continue
    if (!strings(val(attr(n, 'source_ranges'))).some(isWorld)) continue
    const risks = kids(n, 'allow').map((a) => {
      const proto = lit(a, 'protocol') ?? ''
      if (NO_PORTS.test(proto)) return null
      const ports = strings(val(attr(a, 'ports')))
      if (!attr(a, 'ports')) return portRisk(0, 65535) // no ports = every port of that protocol
      return worst(ports.map(parseRange).map((x) => (x ? portRisk(x[0], x[1]) : null)))
    })
    add(n, n.line, worst(risks), 'google')
  }
  return hits
}

// ------------------------------------------------------------------ storage

const PUBLIC_ACL = new Set(['public-read', 'public-read-write', 'authenticated-read'])

function publicStorage(p: Project): Hit[] {
  const hits: Hit[] = []
  for (const n of resources(p, 'aws_s3_bucket', 'aws_s3_bucket_acl')) {
    const acl = lit(n, 'acl')
    if (acl && PUBLIC_ACL.has(acl))
      hits.push({ nodeId: owner(p, n, /^aws_s3_bucket$/), file: n.file, line: lineOf(n, 'acl'), title: `S3 bucket ACL is "${acl}"`, why: `The "${acl}" ACL lets ${acl === 'authenticated-read' ? 'any AWS account in the world' : 'anyone on the internet'} read${acl === 'public-read-write' ? ' and write' : ''} the objects in this bucket. Most data leaks from S3 start like this.` })
  }
  for (const n of resources(p, 'aws_s3_bucket_public_access_block')) {
    const off = ['block_public_acls', 'block_public_policy', 'ignore_public_acls', 'restrict_public_buckets'].filter((k) => lit(n, k) === 'false')
    if (off.length)
      hits.push({
        nodeId: owner(p, n, /^aws_s3_bucket$/),
        file: n.file,
        line: lineOf(n, off[0]),
        severity: 'medium',
        title: 'S3 public access block is switched off',
        why: `${off.join(', ')} ${off.length > 1 ? 'are' : 'is'} set to false, so a public ACL or bucket policy added later (by anyone) would actually make data public.`,
        fix: 'Set all four flags to true unless this bucket really hosts public files; for a public website prefer CloudFront with an origin access control.',
      })
  }
  for (const n of resources(p, 'azurerm_storage_container')) {
    const t = lit(n, 'container_access_type')
    if (t === 'blob' || t === 'container')
      hits.push({ nodeId: n.id, line: lineOf(n, 'container_access_type'), title: `Storage container is public ("${t}")`, why: `container_access_type = "${t}" lets anyone on the internet ${t === 'container' ? 'list and read every blob' : 'read any blob whose name they know'} without credentials.`, fix: 'container_access_type = "private" and share files with SAS tokens or a CDN instead.' })
  }
  for (const n of resources(p, 'azurerm_storage_account'))
    for (const k of ['allow_nested_items_to_be_public', 'allow_blob_public_access'])
      if (lit(n, k) === 'true')
        hits.push({ nodeId: n.id, line: lineOf(n, k), severity: 'medium', title: 'Storage account allows public containers', why: `${k} = true means any container in this account can be switched to public access, exposing its blobs without credentials.`, fix: `${k} = false` })
  for (const n of resources(p, 'google_storage_bucket_iam_member', 'google_storage_bucket_iam_binding')) {
    const members = [lit(n, 'member'), ...strings(val(attr(n, 'members')))]
    const pub = members.find((m) => m === 'allUsers' || m === 'allAuthenticatedUsers')
    if (pub)
      hits.push({ nodeId: owner(p, n, /^google_storage_bucket$/), file: n.file, line: lineOf(n, attr(n, 'member') ? 'member' : 'members'), title: `Bucket granted to ${pub}`, why: `${pub} means ${pub === 'allUsers' ? 'anyone on the internet' : 'anyone with any Google account'}: they get ${lit(n, 'role') ?? 'this role'} on every object in the bucket.`, fix: 'Grant the role to specific service accounts or groups; serve public files through Cloud CDN / a load balancer if they must be public.' })
  }
  return hits
}

function s3NoPublicAccessBlock(p: Project): Hit[] {
  if (hasType(p, 'aws_s3_account_public_access_block')) return []
  const covered = new Set<string>()
  for (const n of resources(p, 'aws_s3_bucket_public_access_block')) for (const d of n.deps) covered.add(d.target)
  return resources(p, 'aws_s3_bucket')
    .filter((n) => !covered.has(n.id))
    .map((n) => ({ nodeId: n.id, line: n.line }))
}

interface EncryptionRow {
  type: string
  attr: string
  /** resources that are encrypted anyway */
  skip?: (n: InfraNode, p: Project) => boolean
}
/** settings that must be literally true for data at rest to be encrypted (missing = provider default = off) */
const ENCRYPTION: EncryptionRow[] = [
  { type: 'aws_db_instance', attr: 'storage_encrypted', skip: (n) => !!attr(n, 'replicate_source_db') || !!attr(n, 'kms_key_id') || !!attr(n, 'snapshot_identifier') },
  { type: 'aws_rds_cluster', attr: 'storage_encrypted', skip: (n) => lit(n, 'engine_mode') === 'serverless' || !!attr(n, 'kms_key_id') || !!attr(n, 'snapshot_identifier') },
  { type: 'aws_ebs_volume', attr: 'encrypted', skip: (n, p) => !!attr(n, 'kms_key_id') || !!attr(n, 'snapshot_id') || hasType(p, 'aws_ebs_encryption_by_default') },
  { type: 'aws_efs_file_system', attr: 'encrypted', skip: (n) => !!attr(n, 'kms_key_id') },
]

function unencrypted(p: Project): Hit[] {
  const hits: Hit[] = []
  for (const row of ENCRYPTION)
    for (const n of resources(p, row.type)) {
      const a = attr(n, row.attr)
      const v = a ? literalValue(val(a)!) : undefined
      if (a ? v !== 'false' : row.skip?.(n, p)) continue // reference or true: fine
      hits.push({ nodeId: n.id, line: a?.line ?? n.line, fix: `${row.attr} = true  # optionally kms_key_id = aws_kms_key.x.arn`, why: `${a ? `${row.attr} is false` : `${row.attr} is not set and defaults to false`}, so the data on disk, its backups and snapshots are stored unencrypted. Encryption cannot be switched on later without recreating it.` })
    }
  // block devices explicitly unencrypted
  const devs: [string, (n: InfraNode) => Body[]][] = [
    ['aws_instance', (n) => [...kids(n, 'root_block_device'), ...kids(n, 'ebs_block_device')]],
    ['aws_launch_template', (n) => kids(n, 'block_device_mappings').flatMap((b) => kids(b, 'ebs'))],
  ]
  for (const [type, get] of devs)
    for (const n of resources(p, type))
      for (const b of get(n))
        if (lit(b, 'encrypted') === 'false')
          hits.push({ nodeId: n.id, line: attr(b, 'encrypted')?.line, title: 'Disk explicitly unencrypted', why: 'encrypted = false stores this volume and its snapshots unencrypted.', fix: 'encrypted = true' })
  return hits
}

function insecureTransport(p: Project): Hit[] {
  const hits: Hit[] = []
  for (const n of resources(p, 'azurerm_storage_account')) {
    for (const k of ['https_traffic_only_enabled', 'enable_https_traffic_only'])
      if (lit(n, k) === 'false') hits.push({ nodeId: n.id, line: lineOf(n, k), title: 'Storage account accepts plain HTTP', why: `${k} = false lets clients read and write data over unencrypted HTTP, where it can be read or changed in transit.`, fix: `${k} = true` })
    const tls = lit(n, 'min_tls_version')
    if (tls === 'TLS1_0' || tls === 'TLS1_1') hits.push({ nodeId: n.id, line: lineOf(n, 'min_tls_version'), title: `Outdated minimum TLS version (${tls})`, why: 'TLS 1.0 and 1.1 have known weaknesses and are deprecated by every major browser and cloud.', fix: 'min_tls_version = "TLS1_2"' })
  }
  return hits
}

// ------------------------------------------------------------------ databases

const AZURE_DB_FW = /^azurerm_(postgresql|mysql|mariadb|postgresql_flexible|mysql_flexible)_server_firewall_rule$|^azurerm_(mssql|sql)_firewall_rule$/

function dbPublic(p: Project): Hit[] {
  const hits: Hit[] = []
  for (const n of resources(p, 'aws_db_instance', 'aws_rds_cluster_instance'))
    if (lit(n, 'publicly_accessible') === 'true') hits.push({ nodeId: n.id, line: lineOf(n, 'publicly_accessible') })
  for (const n of resources(p, 'google_sql_database_instance'))
    for (const s of kids(n, 'settings'))
      for (const ip of kids(s, 'ip_configuration'))
        for (const an of kids(ip, 'authorized_networks'))
          if (isWorld(lit(an, 'value') ?? '')) hits.push({ nodeId: n.id, line: lineOf(an, 'value'), title: 'Cloud SQL accepts connections from any IP', why: 'An authorized network of 0.0.0.0/0 gives the database a public IP that anyone on the internet can try to log in to.', fix: 'Remove the 0.0.0.0/0 authorized network; use private IP (ipv4_enabled = false + private_network) or the Cloud SQL Auth Proxy.' })
  for (const n of [...p.nodes.values()].filter((x) => x.format === 'terraform' && x.kind === 'resource' && AZURE_DB_FW.test(x.type)))
    if (lit(n, 'start_ip_address') === '0.0.0.0' && lit(n, 'end_ip_address') === '255.255.255.255')
      hits.push({ nodeId: owner(p, n, /_server$/), file: n.file, line: n.line, title: 'Database firewall allows every IP address', why: 'A firewall rule from 0.0.0.0 to 255.255.255.255 lets anyone on the internet reach the database login.', fix: 'Use a private endpoint or VNet integration, or limit start_ip_address / end_ip_address to your own range.' })
  return hits
}

const PROD = /(^|[^a-z])prod(uction)?([^a-z]|$)/i
/** looks like production: "prod" in the address, file or a literal setting, or a Multi-AZ database */
export const prodLooking = (n: InfraNode) => PROD.test(n.id) || PROD.test(n.file) || n.attributes.some((a) => PROD.test(a.expr)) || lit(n, 'multi_az') === 'true'

function noDeletionProtection(p: Project): Hit[] {
  const hits: Hit[] = []
  for (const n of resources(p, 'aws_db_instance', 'aws_rds_cluster')) {
    const a = attr(n, 'deletion_protection')
    if (a && literalValue(val(a)!) !== 'false') continue
    if (prodLooking(n)) hits.push({ nodeId: n.id, line: a?.line ?? n.line })
  }
  // Cloud SQL protects by default: only an explicit false counts
  for (const n of resources(p, 'google_sql_database_instance'))
    if (lit(n, 'deletion_protection') === 'false' && prodLooking(n)) hits.push({ nodeId: n.id, line: lineOf(n, 'deletion_protection') })
  return hits
}

// ------------------------------------------------------------------ IAM

/** each JSON / HCL object's own text, with nested objects blanked (strings are respected) */
export function objectBodies(text: string): string[] {
  const spans: [number, number][] = []
  const stack: number[] = []
  let inStr = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inStr) {
      if (c === '\\') i++
      else if (c === '"') inStr = false
    } else if (c === '"') inStr = true
    else if (c === '{') stack.push(i)
    else if (c === '}' && stack.length) spans.push([stack.pop()!, i])
  }
  return spans.map(([s, e]) => {
    let out = text.slice(s, e + 1)
    for (const [cs, ce] of spans) if (cs > s && ce < e) out = out.slice(0, cs - s) + ' '.repeat(ce - cs + 1) + out.slice(ce - s + 1)
    return out
  })
}

const WILD = (key: string) => new RegExp(`["']?\\b${key}["']?\\s*[:=]\\s*(\\[[^\\]]*["']\\*["'][^\\]]*\\]|["']\\*["'])`)
const ACTION_ANY = WILD('Action')
const RESOURCE_ANY = WILD('Resource')
const DENY = /["']?\bEffect["']?\s*[:=]\s*["']Deny["']/i

/** a policy document (jsonencode(...) or heredoc JSON) with an Allow statement on Action "*" + Resource "*" */
export const policyAllowsAll = (text: string) => objectBodies(text).some((o) => ACTION_ANY.test(o) && RESOURCE_ANY.test(o) && !DENY.test(o))

const ADMIN_ARN = /^arn:aws:iam::aws:policy\/AdministratorAccess$/

function iamWildcard(p: Project): Hit[] {
  const hits: Hit[] = []
  for (const n of p.nodes.values()) {
    if (n.format !== 'terraform') continue
    if (n.kind === 'resource' && n.type.startsWith('aws_iam_')) {
      for (const b of [n as Body, ...kids(n, 'inline_policy')]) {
        const a = attr(b, 'policy')
        if (a && policyAllowsAll(a.expr)) hits.push({ nodeId: n.id, line: a.line })
      }
      const arn = lit(n, 'policy_arn')
      if (arn && ADMIN_ARN.test(arn)) hits.push({ nodeId: n.id, line: lineOf(n, 'policy_arn'), title: 'AdministratorAccess attached', why: 'The AWS-managed AdministratorAccess policy allows every action on every resource. A leaked key or a compromised server with this role owns the whole account.', fix: 'Attach a policy that lists only the actions and resources this role needs (IAM Access Analyzer can generate one from CloudTrail).' })
    }
    if (n.kind === 'data' && n.type === 'aws_iam_policy_document')
      for (const s of kids(n, 'statement')) {
        if ((lit(s, 'effect') ?? 'Allow') === 'Deny') continue
        if (strings(val(attr(s, 'actions'))).includes('*') && strings(val(attr(s, 'resources'))).includes('*')) hits.push({ nodeId: n.id, line: s.line })
      }
    if (n.kind === 'resource' && /^google_project_iam_(member|binding)$/.test(n.type)) {
      const role = lit(n, 'role')
      if (role === 'roles/owner' || role === 'roles/editor')
        hits.push({ nodeId: n.id, line: lineOf(n, 'role'), severity: 'medium', title: `Basic role ${role} granted`, why: `${role} is a basic (primitive) role covering almost every service in the project. Google recommends predefined or custom roles that match what the identity does.`, fix: 'Grant predefined roles instead, e.g. roles/run.invoker, roles/pubsub.publisher, roles/cloudsql.client.' })
    }
  }
  return hits
}

// ------------------------------------------------------------------ secrets

/** resource attributes whose whole purpose is to hold a secret value */
const SECRET_VALUE: Record<string, string> = {
  aws_secretsmanager_secret_version: 'secret_string',
  azurerm_key_vault_secret: 'value',
  google_secret_manager_secret_version: 'secret_data',
}

function hardcodedSecrets(p: Project): Hit[] {
  const hits: Hit[] = []
  const lits = (b: Body, names: (a: HclAttribute) => boolean) => b.attributes.filter((a) => names(a) && isSecretLiteral(quoted(a.expr)))
  for (const n of p.nodes.values()) {
    if (n.format !== 'terraform') continue
    if (n.kind === 'variable') {
      const def = attr(n, 'default')
      const sensitive = lit(n, 'sensitive') === 'true'
      if (def && (sensitive || isSecretName(n.name)) && isSecretLiteral(quoted(def.expr)))
        hits.push({ nodeId: n.id, line: def.line, title: `Secret default for variable "${n.name}"`, why: 'The default value is written in the code, so it is in version control, visible to everyone with repo access and used silently whenever nobody overrides it.', fix: `Remove the default and pass it at run time: export TF_VAR_${n.name}=… (or read it from a secret manager / random_password).` })
    } else if (n.kind === 'provider') {
      for (const a of lits(n, (a) => isSecretName(a.name)))
        hits.push({ nodeId: n.id, line: a.line, title: `Credential "${a.name}" in provider block`, why: 'Cloud credentials written into the provider block end up in version control. Anyone who can read the repo can act as this account.', fix: 'Delete it and let the provider read credentials from the environment (AWS_ACCESS_KEY_ID / ARM_CLIENT_SECRET / GOOGLE_APPLICATION_CREDENTIALS), a profile, or workload identity.' })
      const cred = attr(n, 'credentials')
      if (cred && quoted(cred.expr)?.trim().startsWith('{')) hits.push({ nodeId: n.id, line: cred.line, title: 'Service account key in provider block', why: 'A JSON service account key is pasted into the code. Anyone who can read the repo can act as this service account.', fix: 'Use credentials = file(var.key_path) outside the repo, or better, workload identity / gcloud auth application-default login.' })
    } else if (n.kind === 'resource') {
      const special = Object.hasOwn(SECRET_VALUE, n.type) ? SECRET_VALUE[n.type] : undefined
      for (const a of lits(n, (a) => isSecretName(a.name) || a.name === special))
        hits.push({ nodeId: n.id, line: a.line, title: `Hard-coded secret in "${a.name}"`, why: `The ${a.name} is a literal in the code, so it lives in version control and in plain text in the state file history.`, fix: `${a.name} = var.${a.name}  # sensitive variable without a default, or random_password.x.result / a secret manager` })
    }
  }
  return hits
}

// ------------------------------------------------------------------ misc

function imageLatest(p: Project): Hit[] {
  const hits: Hit[] = []
  const walk = (n: InfraNode, b: Body) => {
    const a = attr(b, 'image')
    const e = val(a)
    const v = a && e && /^\s*"[^"]*"\s*$/.test(e) ? e.trim().slice(1, -1) : undefined
    if (v && !v.includes('@')) {
      const last = v.split('/').pop() ?? ''
      const tag = last.includes(':') ? last.slice(last.lastIndexOf(':') + 1) : undefined
      if (tag === 'latest' || (tag === undefined && !v.includes('${'))) hits.push({ nodeId: n.id, line: a!.line })
    }
    for (const c of b.blocks) walk(n, c)
  }
  for (const n of p.nodes.values()) if (n.format === 'terraform' && n.kind === 'resource') walk(n, n)
  return hits
}

const keyVaultPurge = (p: Project): Hit[] =>
  resources(p, 'azurerm_key_vault')
    .filter((n) => {
      const a = attr(n, 'purge_protection_enabled')
      return !a || literalValue(val(a)!) === 'false' // missing = provider default (off); references are not flagged
    })
    .map((n) => ({ nodeId: n.id, line: lineOf(n, 'purge_protection_enabled') }))

// ------------------------------------------------------------------ rule table

export const TERRAFORM_RULES: Rule[] = [
  { id: 'tf-open-ingress', format: 'terraform', severity: 'high', title: 'Port open to the internet', why: 'Anyone on the internet can connect.', fix: FIX_INGRESS.aws, check: openIngress },
  { id: 'tf-public-storage', format: 'terraform', severity: 'high', title: 'Storage readable by anyone', why: 'Objects can be read without credentials.', fix: 'Remove the public ACL (acl = "private" or delete it) and keep aws_s3_bucket_public_access_block with all four flags true.', check: publicStorage },
  {
    id: 'tf-s3-no-public-access-block', format: 'terraform', severity: 'low', title: 'No S3 public access block',
    why: 'Nothing in this code blocks public access to the bucket. New buckets block it by default today, but one public ACL or bucket policy added later would expose the data.',
    fix: 'resource "aws_s3_bucket_public_access_block" "x" {\n  bucket                  = aws_s3_bucket.x.id\n  block_public_acls       = true\n  block_public_policy     = true\n  ignore_public_acls      = true\n  restrict_public_buckets = true\n}',
    check: s3NoPublicAccessBlock,
  },
  { id: 'tf-unencrypted-storage', format: 'terraform', severity: 'medium', title: 'Storage not encrypted at rest', why: 'Data on disk is not encrypted.', fix: 'storage_encrypted = true', check: unencrypted },
  { id: 'tf-insecure-transport', format: 'terraform', severity: 'medium', title: 'Weak encryption in transit', why: 'Traffic can be read in transit.', fix: 'min_tls_version = "TLS1_2"', check: insecureTransport },
  {
    id: 'tf-db-public', format: 'terraform', severity: 'high', title: 'Database reachable from the internet',
    why: 'publicly_accessible = true gives the database a public IP address. Combined with a permissive security group, anyone can try to log in, and database ports are scanned constantly.',
    fix: 'publicly_accessible = false  # reach it from inside the VPC, through a bastion or SSM port forwarding',
    check: dbPublic,
  },
  {
    id: 'tf-iam-wildcard', format: 'terraform', severity: 'high', title: 'IAM policy allows everything',
    why: 'A statement with Action "*" on Resource "*" grants full administrator rights. If whatever holds this policy is compromised, so is the whole account.',
    fix: 'List only the actions and resources needed, e.g. Action = ["s3:GetObject"], Resource = "${aws_s3_bucket.x.arn}/*".',
    check: iamWildcard,
  },
  { id: 'tf-hardcoded-secret', format: 'terraform', severity: 'high', title: 'Hard-coded secret', why: 'A secret is written into the code.', fix: 'Pass it in at run time instead.', check: hardcodedSecrets },
  {
    id: 'tf-no-deletion-protection', format: 'terraform', severity: 'low', title: 'Production database without deletion protection',
    why: 'This looks like a production database (named prod or Multi-AZ) but deletion_protection is off, so a mistaken tofu destroy or a resource replacement deletes it, and its data, without any extra confirmation.',
    fix: 'deletion_protection = true  # plus lifecycle { prevent_destroy = true } for an extra guard in code',
    check: noDeletionProtection,
  },
  {
    id: 'tf-image-latest', format: 'terraform', severity: 'low', title: 'Container image uses :latest',
    why: 'A :latest (or untagged) image can change under you: two deploys of the same code may run different software, and rollbacks are not reliable.',
    fix: 'Pin a version or digest, e.g. image = "…/events-api:1.4.2" or "…/events-api@sha256:…".',
    check: imageLatest,
  },
  {
    id: 'tf-keyvault-purge-protection', format: 'terraform', severity: 'low', title: 'Key Vault without purge protection',
    why: 'Without purge protection a deleted vault (or secret) can be purged immediately, by mistake or by an attacker, and is then gone for good.',
    fix: 'purge_protection_enabled = true  # note: cannot be turned off again once enabled',
    check: keyVaultPurge,
  },
]
