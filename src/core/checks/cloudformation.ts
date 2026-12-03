/**
 * AWS CloudFormation / SAM checks, mirroring the Terraform AWS rules.
 *
 * Templates are re-read from `project.files` (adapter attributes are masked and
 * truncated). Only literal values fire: `!Ref`, `!Sub`, `!If` … are never evaluated,
 * so `StorageEncrypted: !Ref Encrypt` or `CidrIp: !Ref AllowedRange` is never flagged.
 */
import type { InfraNode, Project } from '../model/build'
import { detectFormat } from '../adapters/detect'
import { lines, parseTemplate } from '../adapters/cloudformation'
import { portRisk, type PortRisk } from './terraform'
import type { Hit, Rule } from './types'

type Obj = Record<string, unknown>
const asObj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {})
const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined ? [] : [v])

interface CfnResource {
  file: string
  logicalId: string
  type: string
  props: Obj
  /** line of a key under the resource (`['Properties', 'X']`), falling back to the resource line */
  line: (path: (string | number)[]) => number
  /** graph nodes for it (a template used by two nested stacks appears twice) */
  nodes: InfraNode[]
}

/** every resource of every uploaded template, with lines and its graph nodes */
function cfnResources(p: Project): CfnResource[] {
  const byFileName = new Map<string, InfraNode[]>()
  for (const n of p.nodes.values())
    if (n.format === 'cloudformation' && (n.kind === 'resource' || n.kind === 'module') && !n.implicit) {
      const k = `${n.file}\0${n.name}`
      ;(byFileName.get(k) ?? byFileName.set(k, []).get(k)!).push(n)
    }
  const out: CfnResource[] = []
  for (const f of p.files) {
    if (p.renderInputs.has(f.path) || detectFormat(f) !== 'cloudformation') continue
    const t = parseTemplate(f)
    if (t.errors.length) continue
    const ln = lines(t)
    for (const [logicalId, r] of Object.entries(asObj(t.js.Resources))) {
      const res = asObj(r)
      if (typeof res.Type !== 'string') continue
      const nodes = byFileName.get(`${f.path}\0${logicalId}`) ?? []
      if (!nodes.length) continue
      const base = ln.keyLine(['Resources', logicalId])
      out.push({ file: f.path, logicalId, type: res.Type, props: asObj(res.Properties), line: (path) => ln.keyLine(['Resources', logicalId, ...path], base), nodes })
    }
  }
  return out
}

const of = (rs: CfnResource[], ...types: string[]) => rs.filter((r) => types.includes(r.type))
const hitsFor = (r: CfnResource, h: Omit<Hit, 'nodeId'>): Hit[] => r.nodes.map((n) => ({ nodeId: n.id, file: r.file, ...h }))
/** a literal boolean (`true`, `"true"`); undefined for references and missing values */
const bool = (v: unknown): boolean | undefined => (v === true || v === 'true' ? true : v === false || v === 'false' ? false : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : typeof v === 'string' && /^-?\d+$/.test(v) ? Number(v) : undefined)

// ------------------------------------------------------------------ open ingress

const WORLD = new Set(['0.0.0.0/0', '::/0'])

/** an ingress rule open to the world on risky ports (literal values only) */
function ruleRisk(rule: Obj): PortRisk | null {
  const cidrs = [rule.CidrIp, rule.CidrIpv6].filter((c): c is string => typeof c === 'string')
  if (!cidrs.some((c) => WORLD.has(c.trim()))) return null
  const proto = typeof rule.IpProtocol === 'string' || typeof rule.IpProtocol === 'number' ? String(rule.IpProtocol).toLowerCase() : undefined
  if (proto === undefined) return null
  if (/^(icmp|icmpv6|1|58)$/.test(proto)) return null
  if (proto === '-1' || proto === 'all') return portRisk(0, 65535)
  const from = num(rule.FromPort)
  const to = num(rule.ToPort)
  if (from === undefined || to === undefined) return null
  return from === -1 && to === -1 ? portRisk(0, 65535) : portRisk(from, to)
}

const ingressHit = (risk: PortRisk) => ({
  severity: risk.severity,
  title: `${risk.label[0].toUpperCase()}${risk.label.slice(1)} open to the internet`,
  why: `Anyone on the internet (0.0.0.0/0) can connect to ${risk.label}. ${risk.severity === 'high' ? 'Admin and database ports are found by scanners within minutes and then brute-forced or exploited.' : 'Only web ports (80/443) normally need to be public; everything else widens the attack surface.'}`,
})

function openIngress(p: Project): Hit[] {
  const hits: Hit[] = []
  const rs = cfnResources(p)
  for (const r of of(rs, 'AWS::EC2::SecurityGroup'))
    asList(r.props.SecurityGroupIngress).forEach((rule, i) => {
      const risk = ruleRisk(asObj(rule))
      if (risk) hits.push(...hitsFor(r, { line: r.line(['Properties', 'SecurityGroupIngress', i]), ...ingressHit(risk) }))
    })
  for (const r of of(rs, 'AWS::EC2::SecurityGroupIngress')) {
    const risk = ruleRisk(r.props)
    if (!risk) continue
    // shown on the group the rule belongs to, if it is in the upload
    for (const n of r.nodes) {
      const group = n.deps.find((d) => d.via === 'GroupId' && p.nodes.get(d.target)?.type === 'AWS::EC2::SecurityGroup')?.target
      hits.push({ nodeId: group ?? n.id, file: r.file, line: r.line([]), ...ingressHit(risk) })
    }
  }
  return hits
}

// ------------------------------------------------------------------ S3, RDS

function s3NoPublicAccessBlock(p: Project): Hit[] {
  const hits: Hit[] = []
  for (const r of of(cfnResources(p), 'AWS::S3::Bucket')) {
    const pab = r.props.PublicAccessBlockConfiguration
    if (pab === undefined) {
      hits.push(...hitsFor(r, { line: r.line([]) }))
      continue
    }
    const off = ['BlockPublicAcls', 'BlockPublicPolicy', 'IgnorePublicAcls', 'RestrictPublicBuckets'].filter((k) => bool(asObj(pab)[k]) === false)
    if (off.length)
      hits.push(
        ...hitsFor(r, {
          line: r.line(['Properties', 'PublicAccessBlockConfiguration', off[0]]),
          title: 'S3 public access block switched off',
          why: `${off.join(', ')} ${off.length > 1 ? 'are' : 'is'} false, so a public ACL or bucket policy on this bucket takes effect and can expose the data to anyone.`,
        }),
      )
  }
  return hits
}

function unencrypted(p: Project): Hit[] {
  const hits: Hit[] = []
  for (const r of of(cfnResources(p), 'AWS::RDS::DBInstance', 'AWS::RDS::DBCluster')) {
    const pr = r.props
    // Aurora instances inherit the cluster's setting; replicas and restores inherit their source's
    if (r.type === 'AWS::RDS::DBInstance' && ('DBClusterIdentifier' in pr || 'SourceDBInstanceIdentifier' in pr || 'DBSnapshotIdentifier' in pr)) continue
    if (r.type === 'AWS::RDS::DBCluster' && (pr.EngineMode === 'serverless' || 'SnapshotIdentifier' in pr || 'SourceDBClusterIdentifier' in pr)) continue
    if ('KmsKeyId' in pr) continue
    const set = 'StorageEncrypted' in pr
    if (set && bool(pr.StorageEncrypted) !== false) continue // true or a reference
    hits.push(
      ...hitsFor(r, {
        line: r.line(set ? ['Properties', 'StorageEncrypted'] : []),
        why: `${set ? 'StorageEncrypted is false' : 'StorageEncrypted is not set and defaults to false'}, so the data on disk, its backups and snapshots are stored unencrypted. Encryption cannot be switched on later without recreating the database.`,
        fix: 'StorageEncrypted: true  # optionally KmsKeyId: !Ref DbKey',
      }),
    )
  }
  return hits
}

function dbPublic(p: Project): Hit[] {
  return of(cfnResources(p), 'AWS::RDS::DBInstance')
    .filter((r) => bool(r.props.PubliclyAccessible) === true)
    .flatMap((r) => hitsFor(r, { line: r.line(['Properties', 'PubliclyAccessible']) }))
}

// ------------------------------------------------------------------ IAM

const ADMIN_ARN = /:policy\/AdministratorAccess$/
const has = (v: unknown, s: string) => asList(v).some((x) => x === s)

/** statements allowing Action "*" on Resource "*" */
const allowsAll = (doc: unknown) =>
  asList(asObj(doc).Statement).some((s) => {
    const st = asObj(s)
    return st.Effect === 'Allow' && has(st.Action, '*') && has(st.Resource, '*')
  })

function iamWildcard(p: Project): Hit[] {
  const hits: Hit[] = []
  for (const r of cfnResources(p)) {
    const docs: [unknown, (string | number)[]][] = []
    if (r.type === 'AWS::IAM::ManagedPolicy' || r.type === 'AWS::IAM::Policy') docs.push([r.props.PolicyDocument, ['Properties', 'PolicyDocument']])
    if (/^AWS::IAM::(Role|User|Group)$/.test(r.type)) asList(r.props.Policies).forEach((x, i) => docs.push([asObj(x).PolicyDocument, ['Properties', 'Policies', i]]))
    // SAM: Policies may hold inline policy documents next to policy templates and managed policy names
    if (r.type === 'AWS::Serverless::Function' || r.type === 'AWS::Serverless::StateMachine')
      asList(r.props.Policies).forEach((x, i) => docs.push([x, ['Properties', 'Policies', i]]))
    for (const [doc, path] of docs) if (allowsAll(doc)) hits.push(...hitsFor(r, { line: r.line(path) }))
    if (/^AWS::IAM::(Role|User|Group)$/.test(r.type) || r.type === 'AWS::Serverless::Function')
      asList(r.type === 'AWS::Serverless::Function' ? r.props.Policies : r.props.ManagedPolicyArns).forEach((a, i) => {
        if (typeof a === 'string' && (ADMIN_ARN.test(a) || a === 'AdministratorAccess'))
          hits.push(
            ...hitsFor(r, {
              line: r.line(['Properties', r.type === 'AWS::Serverless::Function' ? 'Policies' : 'ManagedPolicyArns', i]),
              title: 'AdministratorAccess attached',
              why: 'The AWS-managed AdministratorAccess policy allows every action on every resource. A leaked key or a compromised function or server with this role owns the whole account.',
              fix: 'Attach a policy that lists only the actions and resources this role needs (IAM Access Analyzer can generate one from CloudTrail).',
            }),
          )
      })
  }
  return hits
}

export const CLOUDFORMATION_RULES: Rule[] = [
  {
    id: 'cfn-open-ingress', format: 'cloudformation', severity: 'high', title: 'Port open to the internet', why: 'Anyone on the internet can connect.',
    fix: 'Limit CidrIp to a known range (e.g. 203.0.113.0/24, your VPN or office) or use SourceSecurityGroupId; reach machines through SSM Session Manager instead of opening SSH/RDP.',
    check: openIngress,
  },
  {
    id: 'cfn-s3-no-public-access-block', format: 'cloudformation', severity: 'low', title: 'No S3 public access block',
    why: 'Nothing in this template blocks public access to the bucket. New buckets block it by default today, but one public ACL or bucket policy added later would expose the data.',
    fix: 'PublicAccessBlockConfiguration:\n  BlockPublicAcls: true\n  BlockPublicPolicy: true\n  IgnorePublicAcls: true\n  RestrictPublicBuckets: true',
    check: s3NoPublicAccessBlock,
  },
  { id: 'cfn-unencrypted-storage', format: 'cloudformation', severity: 'medium', title: 'Database storage not encrypted', why: 'Data on disk is not encrypted.', fix: 'StorageEncrypted: true', check: unencrypted },
  {
    id: 'cfn-db-public', format: 'cloudformation', severity: 'high', title: 'Database reachable from the internet',
    why: 'PubliclyAccessible: true gives the database a public IP address. Combined with a permissive security group, anyone can try to log in, and database ports are scanned constantly.',
    fix: 'PubliclyAccessible: false  # reach it from inside the VPC, through a bastion or SSM port forwarding',
    check: dbPublic,
  },
  {
    id: 'cfn-iam-wildcard', format: 'cloudformation', severity: 'high', title: 'IAM policy allows everything',
    why: 'A statement with Action "*" on Resource "*" grants full administrator rights. If whatever holds this policy is compromised, so is the whole account.',
    fix: 'List only the actions and resources needed, e.g. Action: [s3:GetObject] and Resource: !Sub "${Bucket.Arn}/*".',
    check: iamWildcard,
  },
]
