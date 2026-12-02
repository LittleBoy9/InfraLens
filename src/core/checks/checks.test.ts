import { describe, expect, it } from 'vitest'
import { buildProject } from '../model/build'
import { countBySeverity, issuesByNode, RULES, runChecks } from './index'
import { policyAllowsAll, portRisk, objectBodies } from './terraform'
import { envNames } from './dockerfile'
import { isSecretLiteral, isSecretName, urlWithPassword } from './secrets'
import { awsSample } from '../../samples/aws'
import { azureSample } from '../../samples/azure'
import { gcpSample } from '../../samples/gcp'
import { dockerSample } from '../../samples/docker'

const run = (path: string, content: string, ruleId: string) => runChecks(buildProject([{ path, content }])).filter((f) => f.ruleId === ruleId)
const tf = (code: string, ruleId: string) => run('main.tf', code, ruleId)
const compose = (yaml: string, ruleId: string) => run('compose.yaml', yaml, ruleId)
const docker = (src: string, ruleId: string) => run('Dockerfile', src, ruleId)
const svc = (body: string) => `services:\n  app:\n${body.replace(/^/gm, '    ')}\n`

describe('rule table', () => {
  it('has unique ids and complete texts', () => {
    expect(new Set(RULES.map((r) => r.id)).size).toBe(RULES.length)
    for (const r of RULES) for (const k of ['title', 'why', 'fix'] as const) expect(r[k].length, `${r.id}.${k}`).toBeGreaterThan(5)
  })
})

describe('samples (each hit is justified in the PR)', () => {
  const ids = (s: typeof awsSample) => runChecks(buildProject(s)).map((f) => `${f.ruleId} ${f.nodeId}`)
  it('AWS: unencrypted RDS, no deletion protection on a Multi-AZ DB, bucket without public access block', () => {
    expect(ids(awsSample)).toEqual(['tf-unencrypted-storage aws_db_instance.main', 'tf-no-deletion-protection aws_db_instance.main', 'tf-s3-no-public-access-block aws_s3_bucket.assets'])
  })
  it('Azure: Key Vault without purge protection', () => {
    expect(ids(azureSample)).toEqual(['tf-keyvault-purge-protection azurerm_key_vault.kv'])
  })
  it('GCP: Cloud Run image on :latest (the Cloud SQL instance is private, so not flagged)', () => {
    expect(ids(gcpSample)).toEqual(['tf-image-latest google_cloud_run_v2_service.api'])
  })
  it('Compose: nginx runtime stage runs as root, untagged distroless base; ${VAR} secrets are not flagged', () => {
    expect(ids(dockerSample)).toEqual(['docker-root-user web/Dockerfile#stage.runtime', 'docker-image-tag api/Dockerfile#image.gcr.io/distroless/nodejs20-debian12'])
  })
  it('summaries', () => {
    const f = runChecks(buildProject(awsSample))
    expect(countBySeverity(f)).toEqual({ high: 0, medium: 1, low: 2 })
    expect(issuesByNode(f).get('aws_db_instance.main')).toEqual({ count: 2, worst: 'medium' })
  })
})

describe('helpers', () => {
  it('portRisk', () => {
    expect(portRisk(443, 443)).toBeNull()
    expect(portRisk(80, 80)).toBeNull()
    expect(portRisk(22, 22)).toEqual({ severity: 'high', label: 'SSH (22)' })
    expect(portRisk(0, 65535)?.label).toBe('all ports')
    expect(portRisk(5400, 5500)?.label).toBe('PostgreSQL (5432)')
    expect(portRisk(8080, 8080)).toEqual({ severity: 'medium', label: 'port 8080' })
  })
  it('secret names and values', () => {
    for (const k of ['db_password', 'JWT_SECRET', 'api_key', 'secret_key', 'access_key', 'GITHUB_TOKEN', 'DB_PASS']) expect(isSecretName(k), k).toBe(true)
    for (const k of ['password_length', 'token_ttl', 'POSTGRES_PASSWORD_FILE', 'secret_arn', 'AUTH_METHOD', 'OAUTH_SCOPES', 'author', 'PASSENGER_APP', 'access_key_id']) expect(isSecretName(k), k).toBe(false)
    expect(isSecretLiteral('hunter2')).toBe(true)
    for (const v of ['', 'true', 'yes', '${DB_PASSWORD}', '$TOKEN', 'arn:aws:secretsmanager:x', '/run/secrets/db', undefined]) expect(isSecretLiteral(v), String(v)).toBe(false)
    expect(urlWithPassword('postgres://u:hunter2@db/x')).toBe(true)
    expect(urlWithPassword('postgres://u:${PW}@db/x')).toBe(false)
    expect(urlWithPassword('redis://cache:6379')).toBe(false)
  })
  it('policyAllowsAll respects statements, Deny and strings with braces', () => {
    expect(policyAllowsAll('jsonencode({ Statement = [{ Effect = "Allow", Action = "*", Resource = "*" }] })')).toBe(true)
    expect(policyAllowsAll('{"Statement":[{"Effect":"Allow","Action":["s3:Get*","*"],"Resource":["*"]}]}')).toBe(true)
    expect(policyAllowsAll('jsonencode({ Statement = [{ Effect = "Deny", Action = "*", Resource = "*" }] })')).toBe(false)
    expect(policyAllowsAll('jsonencode({ Statement = [{ Action = "*", Resource = "${aws_s3_bucket.x.arn}/*" }] })')).toBe(false)
    expect(policyAllowsAll('jsonencode({ Statement = [{ Action = "s3:*", Resource = "*" }, { Action = "*", Resource = "arn:x" }] })')).toBe(false)
    expect(objectBodies('{ a = { b = 1 } }')[1]).toBe('{ a =           }')
  })
  it('envNames', () => {
    expect(envNames('A=1 B_TOKEN="x y"')).toEqual(['A', 'B_TOKEN'])
    expect(envNames('API_KEY some value')).toEqual(['API_KEY'])
  })
})

describe('Terraform rules', () => {
  const sg = (ingress: string) => `resource "aws_security_group" "x" {\n  ingress {\n${ingress}\n  }\n}`
  it('tf-open-ingress: AWS', () => {
    const ssh = tf(sg('from_port = 22\nto_port = 22\nprotocol = "tcp"\ncidr_blocks = ["0.0.0.0/0"]'), 'tf-open-ingress')
    expect(ssh).toHaveLength(1)
    expect(ssh[0]).toMatchObject({ severity: 'high', nodeId: 'aws_security_group.x', title: 'SSH (22) open to the internet', line: 2 })
    expect(tf(sg('from_port = 0\nto_port = 0\nprotocol = "-1"\nipv6_cidr_blocks = ["::/0"]'), 'tf-open-ingress')[0].title).toBe('All ports open to the internet')
    expect(tf(sg('from_port = 8080\nto_port = 8080\nprotocol = "tcp"\ncidr_blocks = ["0.0.0.0/0"]'), 'tf-open-ingress')[0].severity).toBe('medium')
    // negatives: web port, private range, reference, computed port
    expect(tf(sg('from_port = 443\nto_port = 443\nprotocol = "tcp"\ncidr_blocks = ["0.0.0.0/0"]'), 'tf-open-ingress')).toEqual([])
    expect(tf(sg('from_port = 22\nto_port = 22\nprotocol = "tcp"\ncidr_blocks = ["10.0.0.0/8"]'), 'tf-open-ingress')).toEqual([])
    expect(tf(sg('from_port = 22\nto_port = 22\nprotocol = "tcp"\ncidr_blocks = var.allowed'), 'tf-open-ingress')).toEqual([])
    expect(tf(sg('from_port = var.p\nto_port = var.p\nprotocol = "tcp"\ncidr_blocks = ["0.0.0.0/0"]'), 'tf-open-ingress')).toEqual([])
    expect(tf('resource "aws_security_group_rule" "r" {\n  type = "ingress"\n  from_port = 3389\n  to_port = 3389\n  protocol = "tcp"\n  cidr_blocks = ["0.0.0.0/0"]\n}', 'tf-open-ingress')[0].title).toBe('RDP (3389) open to the internet')
    expect(tf('resource "aws_security_group_rule" "r" {\n  type = "egress"\n  from_port = 0\n  to_port = 0\n  protocol = "-1"\n  cidr_blocks = ["0.0.0.0/0"]\n}', 'tf-open-ingress')).toEqual([])
    expect(tf('resource "aws_vpc_security_group_ingress_rule" "r" {\n  cidr_ipv4 = "0.0.0.0/0"\n  from_port = 5432\n  to_port = 5432\n  ip_protocol = "tcp"\n}', 'tf-open-ingress')).toHaveLength(1)
  })
  it('tf-open-ingress: Azure and GCP', () => {
    const nsg = (src: string, port: string, dir = 'Inbound') => `resource "azurerm_network_security_group" "n" {\n  security_rule {\n    direction = "${dir}"\n    access = "Allow"\n    protocol = "Tcp"\n    source_address_prefix = "${src}"\n    destination_port_range = "${port}"\n  }\n}`
    expect(tf(nsg('*', '22'), 'tf-open-ingress')[0].severity).toBe('high')
    expect(tf(nsg('Internet', '3389'), 'tf-open-ingress')).toHaveLength(1)
    expect(tf(nsg('*', '443'), 'tf-open-ingress')).toEqual([])
    expect(tf(nsg('VirtualNetwork', '22'), 'tf-open-ingress')).toEqual([])
    expect(tf(nsg('*', '22', 'Outbound'), 'tf-open-ingress')).toEqual([])
    const fw = (ranges: string, allow: string) => `resource "google_compute_firewall" "f" {\n  source_ranges = ${ranges}\n  allow {\n${allow}\n  }\n}`
    expect(tf(fw('["0.0.0.0/0"]', 'protocol = "tcp"\nports = ["22"]'), 'tf-open-ingress')[0].title).toBe('SSH (22) open to the internet')
    expect(tf(fw('["0.0.0.0/0"]', 'protocol = "tcp"'), 'tf-open-ingress')[0].title).toBe('All ports open to the internet')
    expect(tf(fw('["0.0.0.0/0"]', 'protocol = "tcp"\nports = ["80", "443"]'), 'tf-open-ingress')).toEqual([])
    expect(tf(fw('["0.0.0.0/0"]', 'protocol = "icmp"'), 'tf-open-ingress')).toEqual([])
    expect(tf(fw('["35.235.240.0/20"]', 'protocol = "tcp"\nports = ["22"]'), 'tf-open-ingress')).toEqual([])
  })
  it('tf-public-storage', () => {
    expect(tf('resource "aws_s3_bucket" "b" {\n  acl = "public-read"\n}', 'tf-public-storage')).toMatchObject([{ severity: 'high', nodeId: 'aws_s3_bucket.b', line: 2 }])
    const viaAcl = tf('resource "aws_s3_bucket" "b" {}\nresource "aws_s3_bucket_acl" "a" {\n  bucket = aws_s3_bucket.b.id\n  acl = "public-read-write"\n}', 'tf-public-storage')
    expect(viaAcl).toMatchObject([{ nodeId: 'aws_s3_bucket.b', line: 4 }])
    expect(tf('resource "aws_s3_bucket" "b" {}\nresource "aws_s3_bucket_public_access_block" "p" {\n  bucket = aws_s3_bucket.b.id\n  block_public_acls = false\n}', 'tf-public-storage')).toMatchObject([{ severity: 'medium', nodeId: 'aws_s3_bucket.b' }])
    expect(tf('resource "azurerm_storage_container" "c" {\n  container_access_type = "blob"\n}', 'tf-public-storage')).toHaveLength(1)
    expect(tf('resource "google_storage_bucket" "b" {}\nresource "google_storage_bucket_iam_member" "m" {\n  bucket = google_storage_bucket.b.name\n  role = "roles/storage.objectViewer"\n  member = "allUsers"\n}', 'tf-public-storage')).toMatchObject([{ nodeId: 'google_storage_bucket.b' }])
    // negatives
    expect(tf('resource "aws_s3_bucket" "b" {\n  acl = "private"\n}', 'tf-public-storage')).toEqual([])
    expect(tf('resource "aws_s3_bucket" "b" {\n  acl = var.acl\n}', 'tf-public-storage')).toEqual([])
    expect(tf('resource "azurerm_storage_container" "c" {\n  container_access_type = "private"\n}', 'tf-public-storage')).toEqual([])
    expect(tf('resource "google_storage_bucket_iam_member" "m" {\n  member = "serviceAccount:x@y.iam.gserviceaccount.com"\n}', 'tf-public-storage')).toEqual([])
  })
  it('tf-s3-no-public-access-block', () => {
    expect(tf('resource "aws_s3_bucket" "b" {}', 'tf-s3-no-public-access-block')).toHaveLength(1)
    expect(tf('resource "aws_s3_bucket" "b" {}\nresource "aws_s3_bucket_public_access_block" "p" {\n  bucket = aws_s3_bucket.b.id\n}', 'tf-s3-no-public-access-block')).toEqual([])
    expect(tf('resource "aws_s3_bucket" "b" {}\nresource "aws_s3_account_public_access_block" "a" {}', 'tf-s3-no-public-access-block')).toEqual([])
  })
  it('tf-unencrypted-storage', () => {
    expect(tf('resource "aws_db_instance" "d" {\n  engine = "postgres"\n}', 'tf-unencrypted-storage')).toHaveLength(1)
    expect(tf('resource "aws_db_instance" "d" {\n  storage_encrypted = false\n}', 'tf-unencrypted-storage')).toMatchObject([{ line: 2 }])
    expect(tf('resource "aws_ebs_volume" "v" {\n  size = 10\n}', 'tf-unencrypted-storage')).toHaveLength(1)
    expect(tf('resource "aws_instance" "i" {\n  root_block_device {\n    encrypted = false\n  }\n}', 'tf-unencrypted-storage')).toMatchObject([{ line: 3 }])
    // negatives: true, reference, replica, account-wide default, launch template without explicit false
    expect(tf('resource "aws_db_instance" "d" {\n  storage_encrypted = true\n}', 'tf-unencrypted-storage')).toEqual([])
    expect(tf('resource "aws_db_instance" "d" {\n  storage_encrypted = var.enc\n}', 'tf-unencrypted-storage')).toEqual([])
    expect(tf('resource "aws_db_instance" "d" {\n  replicate_source_db = aws_db_instance.x.id\n}', 'tf-unencrypted-storage')).toEqual([])
    expect(tf('resource "aws_ebs_encryption_by_default" "e" {\n  enabled = true\n}\nresource "aws_ebs_volume" "v" {}', 'tf-unencrypted-storage')).toEqual([])
    expect(tf('resource "aws_instance" "i" {\n  root_block_device {\n    volume_size = 20\n  }\n}', 'tf-unencrypted-storage')).toEqual([])
  })
  it('tf-insecure-transport', () => {
    expect(tf('resource "azurerm_storage_account" "s" {\n  min_tls_version = "TLS1_0"\n  https_traffic_only_enabled = false\n}', 'tf-insecure-transport')).toHaveLength(2)
    expect(tf('resource "azurerm_storage_account" "s" {\n  min_tls_version = "TLS1_2"\n}', 'tf-insecure-transport')).toEqual([])
  })
  it('tf-db-public', () => {
    expect(tf('resource "aws_db_instance" "d" {\n  publicly_accessible = true\n}', 'tf-db-public')).toMatchObject([{ severity: 'high', line: 2 }])
    expect(tf('resource "google_sql_database_instance" "d" {\n  settings {\n    ip_configuration {\n      authorized_networks {\n        value = "0.0.0.0/0"\n      }\n    }\n  }\n}', 'tf-db-public')).toMatchObject([{ line: 5 }])
    expect(tf('resource "azurerm_postgresql_flexible_server" "s" {}\nresource "azurerm_postgresql_flexible_server_firewall_rule" "all" {\n  server_id = azurerm_postgresql_flexible_server.s.id\n  start_ip_address = "0.0.0.0"\n  end_ip_address = "255.255.255.255"\n}', 'tf-db-public')).toMatchObject([{ nodeId: 'azurerm_postgresql_flexible_server.s' }])
    expect(tf('resource "aws_db_instance" "d" {\n  publicly_accessible = false\n}', 'tf-db-public')).toEqual([])
    expect(tf('resource "google_sql_database_instance" "d" {\n  settings {\n    ip_configuration {\n      authorized_networks {\n        value = "203.0.113.0/24"\n      }\n    }\n  }\n}', 'tf-db-public')).toEqual([])
    expect(tf('resource "azurerm_mssql_firewall_rule" "azure" {\n  start_ip_address = "0.0.0.0"\n  end_ip_address = "0.0.0.0"\n}', 'tf-db-public')).toEqual([])
  })
  it('tf-iam-wildcard', () => {
    expect(tf('resource "aws_iam_policy" "p" {\n  policy = jsonencode({\n    Statement = [{ Effect = "Allow", Action = "*", Resource = "*" }]\n  })\n}', 'tf-iam-wildcard')).toMatchObject([{ severity: 'high', line: 2 }])
    expect(tf('resource "aws_iam_role" "r" {\n  inline_policy {\n    policy = <<EOF\n{"Statement":[{"Effect":"Allow","Action":"*","Resource":"*"}]}\nEOF\n  }\n}', 'tf-iam-wildcard')).toHaveLength(1)
    expect(tf('data "aws_iam_policy_document" "d" {\n  statement {\n    actions = ["*"]\n    resources = ["*"]\n  }\n}', 'tf-iam-wildcard')).toHaveLength(1)
    expect(tf('resource "aws_iam_role_policy_attachment" "a" {\n  policy_arn = "arn:aws:iam::aws:policy/AdministratorAccess"\n}', 'tf-iam-wildcard')).toHaveLength(1)
    expect(tf('resource "google_project_iam_member" "m" {\n  role = "roles/owner"\n}', 'tf-iam-wildcard')).toMatchObject([{ severity: 'medium' }])
    // negatives
    expect(tf('resource "aws_iam_policy" "p" {\n  policy = jsonencode({\n    Statement = [{ Action = ["s3:GetObject"], Resource = "*" }]\n  })\n}', 'tf-iam-wildcard')).toEqual([])
    expect(tf('data "aws_iam_policy_document" "d" {\n  statement {\n    effect = "Deny"\n    actions = ["*"]\n    resources = ["*"]\n  }\n}', 'tf-iam-wildcard')).toEqual([])
    expect(tf('resource "google_project_iam_member" "m" {\n  role = "roles/run.invoker"\n}', 'tf-iam-wildcard')).toEqual([])
  })
  it('tf-hardcoded-secret', () => {
    expect(tf('variable "db_password" {\n  default = "hunter2"\n}', 'tf-hardcoded-secret')).toMatchObject([{ nodeId: 'var.db_password', line: 2 }])
    expect(tf('variable "conn" {\n  sensitive = true\n  default = "Server=x;Pwd=y"\n}', 'tf-hardcoded-secret')).toHaveLength(1)
    expect(tf('provider "aws" {\n  access_key = "AKIAEXAMPLE"\n  secret_key = "abc"\n}', 'tf-hardcoded-secret')).toHaveLength(2)
    expect(tf('resource "aws_db_instance" "d" {\n  password = "hunter2"\n}', 'tf-hardcoded-secret')).toMatchObject([{ nodeId: 'aws_db_instance.d' }])
    expect(tf('resource "azurerm_key_vault_secret" "s" {\n  value = "hunter2"\n}', 'tf-hardcoded-secret')).toHaveLength(1)
    // negatives: no default, empty, reference, interpolation, non-secret name, metadata names
    expect(tf('variable "db_password" {\n  sensitive = true\n}', 'tf-hardcoded-secret')).toEqual([])
    expect(tf('variable "db_password" {\n  default = ""\n}', 'tf-hardcoded-secret')).toEqual([])
    expect(tf('variable "password_length" {\n  default = 24\n}', 'tf-hardcoded-secret')).toEqual([])
    expect(tf('variable "region" {\n  default = "eu-west-1"\n}', 'tf-hardcoded-secret')).toEqual([])
    expect(tf('resource "aws_db_instance" "d" {\n  password = var.db_password\n}', 'tf-hardcoded-secret')).toEqual([])
    expect(tf('resource "aws_db_instance" "d" {\n  password = "${random_password.p.result}"\n}', 'tf-hardcoded-secret')).toEqual([])
    expect(tf('provider "aws" {\n  region = "eu-west-1"\n}', 'tf-hardcoded-secret')).toEqual([])
  })
  it('tf-no-deletion-protection', () => {
    expect(tf('resource "aws_db_instance" "prod" {\n  engine = "postgres"\n}', 'tf-no-deletion-protection')).toHaveLength(1)
    expect(tf('resource "aws_rds_cluster" "c" {\n  tags = { Environment = "production" }\n}', 'tf-no-deletion-protection')).toHaveLength(1)
    expect(tf('resource "google_sql_database_instance" "prod" {\n  deletion_protection = false\n}', 'tf-no-deletion-protection')).toHaveLength(1)
    expect(tf('resource "aws_db_instance" "dev" {\n  engine = "postgres"\n}', 'tf-no-deletion-protection')).toEqual([])
    expect(tf('resource "aws_db_instance" "prod" {\n  deletion_protection = true\n}', 'tf-no-deletion-protection')).toEqual([])
    expect(tf('resource "google_sql_database_instance" "prod" {}', 'tf-no-deletion-protection')).toEqual([])
    expect(tf('resource "aws_db_instance" "product_catalog" {}', 'tf-no-deletion-protection')).toEqual([])
  })
  it('tf-image-latest', () => {
    expect(tf('resource "google_cloud_run_v2_service" "s" {\n  template {\n    containers {\n      image = "gcr.io/x/api:latest"\n    }\n  }\n}', 'tf-image-latest')).toMatchObject([{ line: 4 }])
    expect(tf('resource "azurerm_container_group" "g" {\n  container {\n    image = "nginx"\n  }\n}', 'tf-image-latest')).toHaveLength(1)
    expect(tf('resource "google_cloud_run_v2_service" "s" {\n  template {\n    containers {\n      image = "gcr.io/x/api:1.2.3"\n    }\n  }\n}', 'tf-image-latest')).toEqual([])
    expect(tf('resource "google_cloud_run_v2_service" "s" {\n  template {\n    containers {\n      image = "gcr.io/x/api:${var.tag}"\n    }\n  }\n}', 'tf-image-latest')).toEqual([])
    expect(tf('resource "google_cloud_run_v2_service" "s" {\n  template {\n    containers {\n      image = var.image\n    }\n  }\n}', 'tf-image-latest')).toEqual([])
  })
  it('tf-keyvault-purge-protection', () => {
    expect(tf('resource "azurerm_key_vault" "k" {}', 'tf-keyvault-purge-protection')).toHaveLength(1)
    expect(tf('resource "azurerm_key_vault" "k" {\n  purge_protection_enabled = true\n}', 'tf-keyvault-purge-protection')).toEqual([])
    expect(tf('resource "azurerm_key_vault" "k" {\n  purge_protection_enabled = var.purge\n}', 'tf-keyvault-purge-protection')).toEqual([])
  })
})

describe('Compose rules', () => {
  it('compose-privileged', () => {
    expect(compose(svc('image: x:1\nprivileged: true'), 'compose-privileged')).toMatchObject([{ nodeId: 'service.app', line: 4, severity: 'high' }])
    expect(compose(svc('image: x:1\nprivileged: false'), 'compose-privileged')).toEqual([])
  })
  it('compose-host-network', () => {
    expect(compose(svc('image: x:1\nnetwork_mode: host'), 'compose-host-network')).toHaveLength(1)
    expect(compose(svc('image: x:1\nnetwork_mode: bridge'), 'compose-host-network')).toEqual([])
  })
  it('compose-docker-socket', () => {
    expect(compose(svc('image: x:1\nvolumes:\n  - /var/run/docker.sock:/var/run/docker.sock:ro'), 'compose-docker-socket')).toMatchObject([{ line: 5 }])
    expect(compose(svc('image: x:1\nvolumes:\n  - type: bind\n    source: /run/docker.sock\n    target: /var/run/docker.sock'), 'compose-docker-socket')).toHaveLength(1)
    expect(compose(svc('image: x:1\nvolumes:\n  - ./data:/data'), 'compose-docker-socket')).toEqual([])
  })
  it('compose-cap-add', () => {
    expect(compose(svc('image: x:1\ncap_add: [SYS_ADMIN, NET_ADMIN]'), 'compose-cap-add')).toMatchObject([{ title: 'Dangerous capability added (SYS_ADMIN)' }])
    expect(compose(svc('image: x:1\ncap_add:\n  - ALL'), 'compose-cap-add')).toHaveLength(1)
    expect(compose(svc('image: x:1\ncap_add: [NET_BIND_SERVICE]'), 'compose-cap-add')).toEqual([])
  })
  it('compose-image-tag', () => {
    expect(compose(svc('image: nginx'), 'compose-image-tag')).toMatchObject([{ title: 'Image has no tag (means :latest)' }])
    expect(compose(svc('image: ghcr.io/acme/api:latest'), 'compose-image-tag')).toHaveLength(1)
    expect(compose(svc('image: localhost:5000/api'), 'compose-image-tag')).toHaveLength(1)
    for (const ok of ['image: nginx:1.27', 'image: localhost:5000/api:2', 'image: api:${TAG}', 'image: nginx@sha256:abc', 'image: myapp\nbuild: .'])
      expect(compose(svc(ok), 'compose-image-tag'), ok).toEqual([])
  })
  it('compose-plaintext-secret', () => {
    expect(compose(svc('image: x:1\nenvironment:\n  DB_PASSWORD: hunter2'), 'compose-plaintext-secret')).toMatchObject([{ line: 5, title: 'Plain-text secret in DB_PASSWORD' }])
    expect(compose(svc('image: x:1\nenvironment:\n  - API_KEY=abc123'), 'compose-plaintext-secret')).toHaveLength(1)
    expect(compose(svc('image: x:1\nenvironment:\n  DATABASE_URL: postgres://u:hunter2@db/app'), 'compose-plaintext-secret')).toMatchObject([{ title: 'Password inside DATABASE_URL URL' }])
    // negatives: references, *_FILE, flags, non-secret names
    expect(
      compose(svc('image: x:1\nenvironment:\n  DB_PASSWORD: ${DB_PASSWORD}\n  POSTGRES_PASSWORD_FILE: /run/secrets/db\n  MYSQL_ALLOW_EMPTY_PASSWORD: "yes"\n  AUTH_METHOD: scram\n  DATABASE_URL: postgres://u:${PW}@db/app'), 'compose-plaintext-secret'),
    ).toEqual([])
    expect(compose(svc('image: x:1\nenvironment:\n  - JWT_SECRET\n  - TOKEN=$TOKEN'), 'compose-plaintext-secret')).toEqual([])
  })
  it('compose-db-port-public', () => {
    expect(compose('services:\n  db:\n    image: postgres:16\n    ports:\n      - "5432:5432"\n', 'compose-db-port-public')).toMatchObject([{ nodeId: 'service.db', line: 5 }])
    expect(compose('services:\n  db:\n    image: mysql:8\n    ports:\n      - target: 3306\n        published: 3306\n', 'compose-db-port-public')).toHaveLength(1)
    expect(compose('services:\n  db:\n    image: postgres:16\n    ports:\n      - "127.0.0.1:5432:5432"\n', 'compose-db-port-public')).toEqual([])
    expect(compose('services:\n  db:\n    image: postgres:16\n    expose: ["5432"]\n', 'compose-db-port-public')).toEqual([])
    expect(compose('services:\n  web:\n    image: nginx:1\n    ports:\n      - "80:80"\n', 'compose-db-port-public')).toEqual([])
  })
})

describe('Dockerfile rules', () => {
  it('docker-root-user', () => {
    expect(docker('FROM node:20\nCMD ["node"]', 'docker-root-user')).toMatchObject([{ nodeId: 'Dockerfile#stage.0', line: 1 }])
    expect(docker('FROM node:20\nUSER node\nUSER root', 'docker-root-user')).toMatchObject([{ line: 3, title: 'Container explicitly runs as root' }])
    expect(docker('FROM node:20 AS base\nUSER node\nFROM base\nCMD ["x"]', 'docker-root-user')).toEqual([])
    expect(docker('FROM node:20 AS build\nUSER node\nFROM nginx:1\n', 'docker-root-user')).toHaveLength(1) // USER in another stage doesn't count
    expect(docker('FROM gcr.io/distroless/static:nonroot', 'docker-root-user')).toEqual([])
    expect(docker('FROM node:20\nUSER 1000:1000', 'docker-root-user')).toEqual([])
  })
  it('docker-add-remote', () => {
    expect(docker('FROM a:1\nADD https://example.com/x.tgz /x\nUSER 1', 'docker-add-remote')).toMatchObject([{ line: 2 }])
    expect(docker('FROM a:1\nADD --checksum=sha256:abc https://example.com/x.tgz /x', 'docker-add-remote')).toEqual([])
    expect(docker('FROM a:1\nADD app.tgz /x', 'docker-add-remote')).toEqual([])
  })
  it('docker-curl-pipe-shell', () => {
    expect(docker('FROM a:1\nRUN curl -fsSL https://get.x.sh | sh', 'docker-curl-pipe-shell')).toHaveLength(1)
    expect(docker('FROM a:1\nRUN wget -qO- https://x | sudo bash -s --', 'docker-curl-pipe-shell')).toHaveLength(1)
    expect(docker('FROM a:1\nRUN curl -fsSLo install.sh https://x && sha256sum -c sum && sh install.sh', 'docker-curl-pipe-shell')).toEqual([])
    expect(docker('FROM a:1\nRUN curl -s https://x | tar xz', 'docker-curl-pipe-shell')).toEqual([])
  })
  it('docker-image-tag', () => {
    expect(docker('FROM ubuntu\nUSER 1', 'docker-image-tag')).toMatchObject([{ nodeId: 'Dockerfile#image.ubuntu', severity: 'low' }])
    expect(docker('FROM node:latest AS b\nFROM b\nUSER 1', 'docker-image-tag')).toHaveLength(1) // FROM <stage> is not an image
    for (const ok of ['FROM node:20', 'FROM scratch', 'FROM node@sha256:abc', 'ARG V=20\nFROM node:${V}', 'FROM localhost:5000/app:2'])
      expect(docker(ok, 'docker-image-tag'), ok).toEqual([])
  })
  it('docker-secret-env', () => {
    expect(docker('FROM a:1\nENV API_TOKEN=abc', 'docker-secret-env')).toMatchObject([{ severity: 'high', line: 2 }])
    expect(docker('FROM a:1\nARG NPM_TOKEN\nRUN npm ci', 'docker-secret-env')).toMatchObject([{ severity: 'medium' }])
    expect(docker('ARG GITHUB_TOKEN\nFROM a:1', 'docker-secret-env')).toMatchObject([{ nodeId: 'Dockerfile#arg.GITHUB_TOKEN' }])
    expect(docker('FROM a:1 AS build\nENV DB_PASSWORD=x\nFROM a:1', 'docker-secret-env')).toMatchObject([{ severity: 'medium' }])
    expect(docker('FROM a:1\nENV NODE_ENV=production PASSWORD_FILE=/run/secrets/pw', 'docker-secret-env')).toEqual([])
  })
  it('docker-package-cache', () => {
    expect(docker('FROM debian:12\nRUN apt-get update && apt-get install -y curl', 'docker-package-cache')).toHaveLength(1)
    expect(docker('FROM alpine:3\nRUN apk add curl', 'docker-package-cache')).toHaveLength(1)
    expect(docker('FROM debian:12\nRUN apt-get update && apt-get install -y curl && rm -rf /var/lib/apt/lists/*', 'docker-package-cache')).toEqual([])
    expect(docker('FROM alpine:3\nRUN apk add --no-cache curl', 'docker-package-cache')).toEqual([])
    expect(docker('FROM debian:12 AS build\nRUN apt-get install -y gcc\nFROM debian:12\nUSER 1', 'docker-package-cache')).toEqual([]) // build stage not shipped
  })
})
