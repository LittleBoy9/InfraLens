import { describe, expect, it } from 'vitest'
import { buildProject, displayAddr, type SourceFile } from '../model/build'
import { computeView } from '../model/view'
import { planSummary, planSummaryText } from '../model/change'
import { detectFormat, WANTED_FILE } from './detect'
import { parseAddress, showValue } from './tfplan'
import { tfplanSample } from '../../samples/tfplan'

const json = (path: string, v: unknown): SourceFile => ({ path, content: JSON.stringify(v) })
const deps = (p: ReturnType<typeof buildProject>, id: string) => p.nodes.get(id)?.deps.map((d) => d.target) ?? []

describe('plan JSON detection and upload filter', () => {
  it('detects plans and show -json state, not other JSON', () => {
    expect(detectFormat(tfplanSample[0])).toBe('tfplan')
    expect(detectFormat(json('state.json', { format_version: '1.0', values: { root_module: {} } }))).toBe('tfplan')
    expect(detectFormat(json('package.json', { name: 'x', dependencies: {} }))).toBeUndefined()
    expect(detectFormat(json('main.tf.json', { format_version: '1.2', resource_changes: [] }))).toBeUndefined()
    expect(detectFormat({ path: 'list.json', content: '[{"format_version":"1"}]' })).toBeUndefined()
  })

  it('reads .json uploads but skips well-known config files', () => {
    expect(WANTED_FILE('plans/prod.json')).toBe(true)
    expect(WANTED_FILE('tfplan.JSON')).toBe(true)
    for (const p of ['package.json', 'web/package-lock.json', 'tsconfig.app.json', 'main.tf.json', '.vscode/settings.json', 'composer.json'])
      expect(WANTED_FILE(p)).toBe(false)
  })

  it('silently ignores unrelated JSON in a mixed upload', () => {
    const p = buildProject([{ path: 'main.tf', content: 'resource "aws_vpc" "v" {}\n' }, json('data.json', { hello: 'world' })])
    expect(p.formats).toEqual(['terraform'])
    expect(p.errors).toEqual([])
  })
})

describe('plan JSON adapter (sample plan)', () => {
  const p = buildProject(tfplanSample)

  it('builds one node per instance, plus the module box, variables and outputs', () => {
    expect(p.formats).toEqual(['tfplan'])
    expect(p.errors).toEqual([])
    expect(p.nodes.size).toBe(23)
    for (const id of ['aws_instance.web[0]', 'aws_instance.web[2]', 'module.network.aws_subnet.private["c"]', 'data.aws_ami.ubuntu', 'module.network', 'var.db_password', 'output.lb_dns_name'])
      expect(p.nodes.has(id)).toBe(true)
    expect(p.nodes.get('module.network')?.expanded).toBe(true)
    expect(p.nodes.get('module.network.aws_subnet.private["a"]')?.moduleId).toBe('module.network')
    expect(p.nodes.get('aws_instance.web[1]')?.name).toBe('web[1]')
    expect(p.nodes.get('aws_instance.web[0]')?.friendly).toBe('EC2 Instance')
    expect(p.verbs.upCmd).toBe('tofu apply plan.out')
    expect(p.verbs.downLabel).toBe('')
  })

  it('maps each instance to its planned action', () => {
    const action = (id: string) => p.nodes.get(id)?.change?.action
    expect(action('aws_instance.web[0]')).toBe('replace')
    expect(action('aws_instance.web[2]')).toBe('create')
    expect(action('aws_security_group.web')).toBe('update')
    expect(action('aws_s3_bucket.legacy_logs')).toBe('delete')
    expect(action('aws_s3_bucket.assets')).toBe('no-op')
    expect(planSummaryText(planSummary(p.nodes.values())!)).toBe('Plan: 7 to add, 2 to change, 4 to destroy.')
    expect(p.nodes.get('aws_s3_bucket.legacy_logs')?.change?.reasons[0]).toMatch(/removed from the configuration/)
    expect(p.nodes.get('aws_security_group.web')?.change?.reasons.join(' ')).toMatch(/outside Terraform/)
  })

  it('wires config references onto instances, through module outputs and state', () => {
    expect(deps(p, 'aws_instance.web[2]')).toEqual(expect.arrayContaining(['data.aws_ami.ubuntu', 'aws_security_group.web', 'module.network.aws_subnet.private["c"]', 'var.instance_count']))
    expect(deps(p, 'aws_security_group.web')).toEqual(['module.network.aws_vpc.this'])
    expect(p.nodes.get('aws_lb_listener.http')?.deps.find((d) => d.target === 'aws_lb_target_group.web')?.via).toBe('default_action.target_group_arn')
    expect(deps(p, 'aws_s3_bucket_policy.legacy_logs')).toEqual(['aws_s3_bucket.legacy_logs'])
    expect(deps(p, 'output.lb_dns_name')).toEqual(['aws_lb.web'])
  })

  it('orders the apply: changes only, deletes in reverse dependency order', () => {
    expect(p.waves.length).toBe(3)
    const wave = (id: string) => p.nodes.get(id)?.wave
    expect(wave('aws_s3_bucket.assets')).toBeUndefined() // no-op: not a step
    expect(wave('module.network.aws_subnet.private["c"]')).toBe(0)
    expect(wave('aws_instance.web[2]')).toBe(1)
    expect(wave('aws_lb_listener.http')).toBe(2)
    // the policy uses the bucket, so it goes first when both are deleted
    expect(wave('aws_s3_bucket_policy.legacy_logs')).toBe(0)
    expect(wave('aws_s3_bucket.legacy_logs')).toBe(1)
  })

  it('shows before → after, masking sensitive values and unknowns', () => {
    const db = p.nodes.get('aws_db_instance.main')!.change!
    expect(db.attrs.map((a) => a.name)).toEqual(['instance_class', 'password'])
    expect(db.attrs[0]).toMatchObject({ before: '"db.t3.medium"', after: '"db.t3.large"' })
    expect(db.attrs[1]).toMatchObject({ before: '(sensitive value)', after: '(sensitive value)', sensitive: true })
    const web = p.nodes.get('aws_instance.web[0]')!.change!.attrs
    expect(web.find((a) => a.name === 'ami')).toMatchObject({ forcesReplacement: true, before: '"ami-0old2023"', after: '"ami-0new2024"' })
    expect(web.find((a) => a.name === 'private_ip')?.after).toBe('(known after apply)')
    // the secret never reaches anything the UI renders
    const shown = JSON.stringify([...p.nodes.values()].map((n) => [n.attributes, n.change, n.value]))
    expect(shown).not.toContain('Secret')
    expect(p.nodes.get('var.db_password')?.secret).toBe(true)
    expect(p.nodes.get('output.lb_dns_name')?.value).toBe('(known after apply)')
  })

  it('points nodes at the line of their address and renders in both views', () => {
    expect(p.nodes.get('aws_instance.web[0]')!.line).toBeGreaterThan(1)
    const easy = computeView(p, 'easy')
    expect(easy.nodes.some((n) => n.id === 'module.network' && n.isContainer)).toBe(true)
    expect(computeView(p, 'detailed').nodes.length).toBe(23)
  })
})

describe('plan JSON edge cases', () => {
  it('empty plan: no changes, no steps', () => {
    const p = buildProject([json('plan.json', { format_version: '1.2', terraform_version: '1.8.0', planned_values: { root_module: {} }, resource_changes: [], configuration: { root_module: {} } })])
    expect(p.errors).toEqual([])
    expect(p.waves).toEqual([])
    expect(planSummary(p.nodes.values())).toBeNull()
  })

  it('no-op plan says "No changes"', () => {
    const r = { address: 'aws_vpc.v', mode: 'managed', type: 'aws_vpc', name: 'v', values: { cidr_block: '10.0.0.0/16' } }
    const p = buildProject([
      json('plan.json', {
        format_version: '1.2',
        planned_values: { root_module: { resources: [r] } },
        resource_changes: [{ ...r, change: { actions: ['no-op'], before: r.values, after: r.values, after_unknown: {} } }],
      }),
    ])
    expect(planSummaryText(planSummary(p.nodes.values())!)).toMatch(/^No changes/)
    expect(p.waves).toEqual([])
  })

  it('state JSON is a read-only current-state view with deps from state', () => {
    const p = buildProject([
      json('state.json', {
        format_version: '1.0',
        terraform_version: '1.8.0',
        values: {
          outputs: { token: { sensitive: true, value: 'hunter2' } },
          root_module: {
            resources: [
              { address: 'aws_vpc.v', mode: 'managed', type: 'aws_vpc', name: 'v', values: { id: 'vpc-1' }, sensitive_values: {} },
              { address: 'aws_subnet.s[0]', mode: 'managed', type: 'aws_subnet', name: 's', index: 0, values: { id: 's-1' }, sensitive_values: {}, depends_on: ['aws_vpc.v'] },
            ],
          },
        },
      }),
    ])
    expect(p.errors).toEqual([])
    expect(deps(p, 'aws_subnet.s[0]')).toEqual(['aws_vpc.v'])
    expect(p.nodes.get('aws_vpc.v')?.change).toBeUndefined()
    expect(p.nodes.get('aws_vpc.v')?.notes?.[0]).toMatch(/state snapshot/)
    expect(p.waves).toEqual([['aws_vpc.v'], ['aws_subnet.s[0]']])
    expect(p.verbs.upCmd).toBe('tofu apply')
    expect(p.verbs.downLabel).toBe('Destroy')
    expect(p.nodes.get('output.token')?.value).toBe('(sensitive value)')
    expect(planSummary(p.nodes.values())).toBeNull()
  })

  it('malformed JSON becomes an error, not a crash', () => {
    const p = buildProject([{ path: 'plan.json', content: '{\n  "format_version": "1.2",\n  "resource_changes": [\n' }])
    expect(p.formats).toEqual(['tfplan'])
    expect(p.errors).toHaveLength(1)
    expect(p.errors[0].message).toMatch(/^Not valid plan JSON/)
  })

  it('flags errored plans and odd shapes without crashing', () => {
    const p = buildProject([json('plan.json', { format_version: '1.2', errored: true, resource_changes: [{ address: 'not an address!' }, null, 3], planned_values: 5 })])
    expect(p.errors.map((e) => e.message)).toEqual(['The plan reported errors, so it may be incomplete.'])
  })
})

describe('addresses and values', () => {
  it('parses instance addresses with module keys', () => {
    expect(parseAddress('module.a["x.y"].module.b[0].data.aws_ami.u')).toEqual({
      modules: [
        { name: 'a', key: '["x.y"]' },
        { name: 'b', key: '[0]' },
      ],
      mode: 'data',
      type: 'aws_ami',
      name: 'u',
      key: '',
    })
    expect(parseAddress('aws_instance.web["a"]')?.key).toBe('["a"]')
    expect(parseAddress('garbage')).toBeNull()
    expect(displayAddr('module.a["k"].aws_s3_bucket.b[0]')).toBe('a["k"] › aws_s3_bucket.b[0]')
  })

  it('masks nested sensitive and unknown values', () => {
    expect(showValue({ user: 'u', pass: 'p' }, { pass: true })).toBe('{"user":"u","pass":(sensitive)}')
    expect(showValue(['a'], undefined, [false, true])).toBe('["a",(known after apply)]')
    expect(showValue('x', true)).toBe('(sensitive value)')
  })
})
