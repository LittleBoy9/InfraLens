import { describe, expect, it } from 'vitest'
import { buildProject, isCreatable } from './build'
import { computeView } from './view'
import { layoutView } from './layout'
import { awsSample } from '../../samples/aws'
import { azureSample } from '../../samples/azure'
import { gcpSample } from '../../samples/gcp'
import { dockerSample } from '../../samples/docker'
import { tfplanSample } from '../../samples/tfplan'
import { kubernetesSample } from '../../samples/kubernetes'
import { cloudformationSample } from '../../samples/cloudformation'
import { githubActionsSample } from '../../samples/githubActions'

const deps = (p: ReturnType<typeof buildProject>, id: string) => p.nodes.get(id)?.deps.map((d) => d.target) ?? []

describe('Terraform', () => {
  const aws = buildProject(awsSample)

  it('parses the AWS sample without errors or dangling references', () => {
    expect(aws.formats).toEqual(['terraform'])
    expect(aws.errors).toEqual([])
    expect(aws.unresolved).toEqual([])
    // 45 before expansion: the four `count = 2` blocks (public/private subnets, their route table associations) are two instances each
    expect(aws.nodes.size).toBe(49)
  })

  it('resolves resource, var, local and data references', () => {
    expect(deps(aws, 'aws_subnet.public[0]')).toEqual(expect.arrayContaining(['aws_vpc.main', 'var.vpc_cidr', 'local.azs']))
    expect(deps(aws, 'local.azs')).toContain('data.aws_availability_zones.available')
    expect(aws.nodes.get('aws_nat_gateway.nat')?.deps.find((d) => d.target === 'aws_internet_gateway.igw')?.explicit).toBe(true)
  })

  it('expands count into instances and keeps instance-level edges', () => {
    expect(aws.nodes.has('aws_subnet.public')).toBe(false)
    expect(aws.nodes.get('aws_subnet.private[1]')?.instanceOf).toBe('aws_subnet.private')
    expect(aws.nodes.get('aws_subnet.private[1]')?.instanceKey).toBe('[1]')
    // subnet_id = aws_subnet.private[count.index].id → only the matching copy
    expect(deps(aws, 'aws_route_table_association.private[1]')).toContain('aws_subnet.private[1]')
    expect(deps(aws, 'aws_route_table_association.private[1]')).not.toContain('aws_subnet.private[0]')
    // aws_subnet.public[0] → that copy; aws_subnet.public[*] → every copy
    expect(deps(aws, 'aws_nat_gateway.nat')).toContain('aws_subnet.public[0]')
    expect(deps(aws, 'aws_nat_gateway.nat')).not.toContain('aws_subnet.public[1]')
    expect(deps(aws, 'aws_lb.web')).toEqual(expect.arrayContaining(['aws_subnet.public[0]', 'aws_subnet.public[1]']))
  })

  it('shows evaluated values next to expressions', () => {
    expect(aws.nodes.get('aws_subnet.private[1]')?.evaluated?.cidr_block).toBe('10.0.11.0/24')
    expect(aws.nodes.get('aws_subnet.private[1]')?.evaluated?.availability_zone).toBe('(known after apply)') // from a data source
    expect(aws.nodes.get('aws_launch_template.web')?.evaluated?.instance_type).toBe('t3.medium') // terraform.tfvars wins over the default
    expect(aws.nodes.get('local.name')?.evaluated?.name).toBe('shop-prod')
    expect(aws.nodes.get('aws_db_instance.main')?.evaluated?.password).toBe('(sensitive)')
    expect(aws.nodes.get('aws_vpc.main')?.evaluated?.cidr_block).toBe('10.0.0.0/16')
  })

  it('orders the apply in dependency waves', () => {
    expect(aws.waves.length).toBe(8)
    expect(aws.nodes.get('aws_vpc.main')?.wave).toBe(0)
    expect(aws.nodes.get('aws_cloudwatch_metric_alarm.high_cpu')?.wave).toBe(7)
    expect(aws.verbs.upCmd).toBe('tofu apply')
  })

  it('reads tfvars into variable values', () => {
    expect(aws.nodes.get('var.instance_type')?.value).toBe('"t3.medium"')
    expect(aws.nodes.get('var.db_password')?.requiredHint).toBeTruthy()
  })

  it('expands local modules and wires their inputs and outputs', () => {
    const gcp = buildProject(gcpSample)
    expect(gcp.nodes.get('module.storage')?.expanded).toBe(true)
    expect(gcp.nodes.get('module.network')?.expanded).toBe(false)
    expect(deps(gcp, 'module.storage.var.name')).toContain('var.project_id')
    expect(deps(gcp, 'google_pubsub_subscription.archiver')).toContain('module.storage.output.bucket_name')
    expect(gcp.waves.length).toBe(4)
  })

  it('expands for_each over a known set (GCP sample)', () => {
    const gcp = buildProject(gcpSample)
    const apis = ['pubsub.googleapis.com', 'run.googleapis.com', 'sqladmin.googleapis.com'].map((k) => `google_project_service.apis["${k}"]`)
    // 20 before expansion: the API service block is one instance per for_each key
    expect(gcp.nodes.size).toBe(22)
    for (const id of apis) expect(gcp.nodes.has(id)).toBe(true)
    expect(gcp.nodes.get(apis[1])?.evaluated?.service).toBe('run.googleapis.com')
    expect(deps(gcp, 'google_pubsub_topic.events')).toEqual(expect.arrayContaining(apis))
    expect(gcp.nodes.get('module.storage.var.location')?.resolved).toBe('europe-west1')
  })

  it('handles the Azure sample', () => {
    const az = buildProject(azureSample)
    expect(az.errors).toEqual([])
    expect(az.nodes.size).toBe(21)
  })
})

describe('Docker Compose + Dockerfile', () => {
  const p = buildProject(dockerSample)

  it('detects both formats and links them', () => {
    expect(p.formats).toEqual(['dockerfile', 'compose'])
    expect(p.primary).toBe('compose')
    expect(p.errors).toEqual([])
    expect(p.unresolved).toEqual([])
    expect(deps(p, 'service.api')).toContain('api/Dockerfile#image')
  })

  it('models stages, base images and skipped stages', () => {
    expect(deps(p, 'api/Dockerfile#stage.runtime')).toEqual(expect.arrayContaining(['api/Dockerfile#stage.build']))
    expect(p.nodes.get('api/Dockerfile#stage.test')?.creatable).toBe(false)
    expect(p.nodes.get('api/Dockerfile#image.node:${NODE_VERSION}-alpine')?.name).toBe('node:20-alpine')
  })

  it('reads .env values, health conditions, profiles and published ports', () => {
    expect(p.nodes.get('env.JWT_SECRET')?.valueFrom).toBe('.env')
    expect(p.nodes.get('env.LOG_LEVEL')?.value).toBe('info')
    expect(p.nodes.get('service.api')?.deps.find((d) => d.target === 'service.db')?.via).toBe('depends_on (healthy)')
    expect(isCreatable(p.nodes.get('service.prometheus')!)).toBe(false)
    expect(deps(p, 'service.proxy')).toContain('host')
  })

  it('starts things in docker compose up order', () => {
    expect(p.waves.length).toBe(7)
    expect(p.nodes.get('service.db')!.wave!).toBeLessThan(p.nodes.get('service.migrate')!.wave!)
    expect(p.nodes.get('service.migrate')!.wave!).toBeLessThan(p.nodes.get('service.api')!.wave!)
    expect(p.nodes.get('service.api')!.wave!).toBeLessThan(p.nodes.get('service.proxy')!.wave!)
  })
})

describe('Terraform plan JSON', () => {
  const p = buildProject(tfplanSample)

  it('reads the sample plan: instances, waves and wording', () => {
    expect(p.formats).toEqual(['tfplan'])
    expect(p.errors).toEqual([])
    expect(p.nodes.size).toBe(23)
    expect(p.waves.length).toBe(3)
    expect(p.waves.flat().length).toBe(11)
    expect(p.verbs.upCmd).toBe('tofu apply plan.out')
  })
})

describe('CloudFormation', () => {
  const c = buildProject(cloudformationSample)

  it('reads the sample without errors or dangling references', () => {
    expect(c.formats).toEqual(['cloudformation'])
    expect(c.primary).toBe('cloudformation')
    expect(c.verbs.upCmd).toBe('aws cloudformation deploy')
    expect(c.errors).toEqual([])
    expect(c.unresolved).toEqual([])
    expect(c.nodes.size).toBe(43)
    expect([...c.nodes.values()].filter((n) => n.kind === 'resource').length).toBe(34)
    expect(c.langOf('cloudformation/template.yaml')).toBe('yaml')
  })

  it('links resources through Ref, GetAtt, Sub, FindInMap, conditions and DependsOn', () => {
    expect(deps(c, 'cfn.PublicSubnetA')).toEqual(['cfn.Vpc'])
    expect(deps(c, 'cfn.TaskDefinition')).toEqual(expect.arrayContaining(['cfn.TaskExecutionRole', 'cfn.TaskRole', 'cfn.Database', 'cfn.UploadsBucket', 'cfn.param.ImageUri']))
    expect(deps(c, 'cfn.TaskRole')).toEqual(['cfn.UploadsBucket'])
    expect(deps(c, 'cfn.WebService')).toEqual(expect.arrayContaining(['cfn.Cluster', 'cfn.TargetGroup', 'cfn.mapping.EnvConfig', 'cfn.PrivateSubnetA']))
    expect(c.nodes.get('cfn.WebService')?.deps.find((d) => d.target === 'cfn.HttpsListener')?.explicit).toBe(true)
    expect(deps(c, 'cfn.HighCpuAlarm')).toContain('cfn.condition.IsProd')
    expect(deps(c, 'cfn.output.AppUrl')).toEqual(['cfn.LoadBalancer'])
    expect(c.nodes.get('cfn.param.DbPassword')?.secret).toBe(true)
  })

  it('orders the deploy in dependency waves', () => {
    expect(c.waves.length).toBe(8)
    expect(c.nodes.get('cfn.Vpc')?.wave).toBe(0)
    expect(c.nodes.get('cfn.Database')?.wave).toBe(4)
    expect(c.nodes.get('cfn.WebService')?.wave).toBe(6)
    expect(c.nodes.get('cfn.HighCpuAlarm')?.wave).toBe(7)
  })

  it('nests subnets in the VPC and draws associations as edges in the Easy view', () => {
    const v = computeView(c, 'easy')
    expect(v.nodes.find((n) => n.id === 'cfn.PrivateSubnetA')?.parent).toBe('cfn.Vpc')
    expect(v.nodes.some((n) => n.id === 'cfn.PublicSubnetARoutes')).toBe(false)
    expect(v.edges.some((e) => e.source === 'cfn.PublicRouteTable' && e.target === 'cfn.PublicSubnetA' && e.style === 'glue')).toBe(true)
  })
})

describe('Kubernetes', () => {
  const k = buildProject(kubernetesSample)
  const id = (s: string) => `k8s.shop.${s}`

  it('reads the sample without errors or dangling references', () => {
    expect(k.formats).toEqual(['kubernetes'])
    expect(k.primary).toBe('kubernetes')
    expect(k.verbs.upCmd).toBe('kubectl apply -f .')
    expect(k.errors).toEqual([])
    expect(k.unresolved).toEqual([])
    expect(k.nodes.size).toBe(15)
    expect(k.langOf('k8s/api.yaml')).toBe('yaml')
  })

  it('links workloads, Services, Ingress, HPA and config', () => {
    expect(deps(k, id('Service.api'))).toContain(id('Deployment.api'))
    expect(deps(k, id('Service.postgres'))).toContain(id('StatefulSet.postgres'))
    expect(deps(k, id('Ingress.shop'))).toEqual(expect.arrayContaining([id('Service.api'), id('Service.web'), id('Secret.shop-tls')]))
    expect(deps(k, id('HorizontalPodAutoscaler.api'))).toContain(id('Deployment.api'))
    expect(deps(k, id('Deployment.api'))).toEqual(expect.arrayContaining([id('Secret.postgres-credentials'), id('ConfigMap.app-config'), id('ServiceAccount.api'), 'k8s.Namespace.shop']))
    expect(deps(k, id('NetworkPolicy.postgres-allow-api'))).toEqual(expect.arrayContaining([id('StatefulSet.postgres'), id('Deployment.api')]))
    expect(deps(k, id('PersistentVolumeClaim.data-postgres'))).toContain(id('StatefulSet.postgres'))
    expect(k.nodes.get(id('Deployment.api'))?.count).toBe('3')
  })

  it('applies in kubectl order: namespace, config, workloads, services, ingress', () => {
    expect(k.waves.length).toBe(5)
    const wave = (s: string) => k.nodes.get(s)?.wave
    expect(wave('k8s.Namespace.shop')).toBe(0)
    expect(wave(id('Secret.postgres-credentials'))).toBe(1)
    expect(wave(id('ConfigMap.app-config'))).toBe(1)
    expect(wave(id('Deployment.api'))).toBe(2)
    expect(wave(id('Service.api'))).toBe(3)
    expect(wave(id('HorizontalPodAutoscaler.api'))).toBe(3)
    expect(wave(id('Ingress.shop'))).toBe(4)
  })

  it('nests everything in its namespace in the Easy view', () => {
    const v = computeView(k, 'easy')
    const byId = new Map(v.nodes.map((n) => [n.id, n]))
    expect(byId.get('k8s.Namespace.shop')?.isContainer).toBe(true)
    expect(byId.get(id('Deployment.web'))?.parent).toBe('k8s.Namespace.shop')
  })

  it('never exposes Secret values', () => {
    const s = k.nodes.get(id('Secret.postgres-credentials'))!
    expect(s.attributes.map((a) => a.expr).join(' ')).not.toContain('change-me')
    expect(s.maskLines).toEqual([18, 19])
  })
})

describe('GitHub Actions', () => {
  const g = buildProject(githubActionsSample)
  const ci = (j: string) => `.github/workflows/ci.yml#job.${j}`
  const dep = (j: string) => `.github/workflows/deploy.yml#job.${j}`
  const reu = (j: string) => `.github/workflows/reusable-deploy.yml#job.${j}`

  it('reads the four workflows and the composite action without errors', () => {
    expect(g.formats).toEqual(['github-actions'])
    expect(g.errors).toEqual([])
    expect(g.unresolved).toEqual([])
    expect(g.nodes.size).toBe(41)
    expect(g.primary).toBe('github-actions')
    expect(g.verbs.upCmd).toBe('gh workflow run')
    expect(g.verbs.downLabel).toBe('')
  })

  it('wires needs, outputs, the matrix, the reusable workflow, workflow_run and the local action', () => {
    expect(deps(g, ci('build'))).toEqual(expect.arrayContaining([ci('lint'), ci('test'), '.github/actions/setup-node-pnpm/action.yml#action']))
    expect(g.nodes.get(ci('report'))?.deps.find((d) => d.target === ci('build') && d.via === 'outputs.version')).toBeTruthy()
    expect(g.nodes.get(ci('test'))).toMatchObject({ kind: 'module', count: '3' })
    expect(g.nodes.get(`${ci('test')}[2]`)?.name).toBe('test (24)')
    expect(deps(g, ci('test'))).toContain(`${ci('test')}.service.postgres`)
    expect(deps(g, dep('staging'))).toEqual(expect.arrayContaining([dep('image'), '.github/workflows/reusable-deploy.yml#workflow']))
    expect(deps(g, '.github/workflows/deploy.yml#on.workflow_run')).toEqual(['.github/workflows/ci.yml#workflow'])
    expect(deps(g, dep('production'))).toEqual(expect.arrayContaining([dep('smoke'), 'gha.var.AWS_DEPLOY_ROLE_ARN', '.github/workflows/deploy.yml#env.AWS_REGION']))
    expect(deps(g, '.github/workflows/release.yml#job.publish')).toContain('gha.secret.NPM_TOKEN')
  })

  it('replays a pipeline run: CI, then the deploy chain through the reusable workflow', () => {
    expect(g.waves.length).toBe(9)
    const wave = (id: string) => g.nodes.get(id)?.wave
    expect(g.waves[0]).toEqual([ci('lint'), `${ci('test')}[0]`, `${ci('test')}[1]`, `${ci('test')}[2]`, '.github/workflows/release.yml#job.verify'])
    expect(wave(ci('build'))).toBe(1)
    expect(wave(ci('report'))).toBe(2)
    expect(wave(dep('image'))).toBe(3)
    expect(wave(reu('migrate'))).toBe(4)
    expect(wave(reu('rollout'))).toBe(5)
    expect(wave(dep('staging'))).toBe(6)
    expect(wave(dep('smoke'))).toBe(7)
    expect(wave(dep('production'))).toBe(8)
  })

  it('draws each workflow as a box in both views', () => {
    for (const mode of ['easy', 'detailed'] as const) {
      const byId = new Map(computeView(g, mode).nodes.map((n) => [n.id, n]))
      expect(byId.get('.github/workflows/ci.yml#workflow')?.isContainer).toBe(true)
      expect(byId.get(ci('build'))?.parent).toBe('.github/workflows/ci.yml#workflow')
      expect(byId.get(`${ci('test')}[0]`)?.parent).toBe(ci('test'))
    }
    expect(computeView(g, 'easy').edges.some((e) => e.source === '.github/workflows/ci.yml#workflow' && e.target === '.github/workflows/deploy.yml#workflow')).toBe(true)
  })
})

describe('views and layout', () => {
  const aws = buildProject(awsSample)

  it('Easy view nests resources and hides glue', () => {
    const v = computeView(aws, 'easy')
    expect(v.nodes.length).toBe(29)
    const byId = new Map(v.nodes.map((n) => [n.id, n]))
    expect(byId.get('aws_vpc.main')?.isContainer).toBe(true)
    expect(byId.get('aws_subnet.public[0]')?.parent).toBe('aws_vpc.main')
    expect(byId.get('aws_subnet.public[1]')?.parent).toBe('aws_vpc.main')
    // the NAT gateway uses one public subnet copy, so it sits inside it
    expect(byId.get('aws_nat_gateway.nat')?.parent).toBe('aws_subnet.public[0]')
    expect(byId.has('aws_route_table_association.public')).toBe(false)
  })

  it('Detailed view shows everything', () => {
    const v = computeView(aws, 'detailed')
    expect(v.nodes.length).toBe(49)
    expect(v.edges.length).toBe(89)
  })

  it('lays out every visible node', async () => {
    const v = computeView(aws, 'easy')
    const res = await layoutView(v, 'RIGHT')
    expect(res.positions.size).toBe(v.nodes.length)
    expect(res.width).toBeGreaterThan(0)
  })
})
