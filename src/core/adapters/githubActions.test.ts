import { describe, expect, it } from 'vitest'
import { buildProject, nodeLabel } from '../model/build'
import { computeView } from '../model/view'
import { diffProjects } from '../model/diff'
import { detectFormat } from './detect'
import { expandMatrix, githubActionsAdapter } from './githubActions'
import { cronText, parseUses } from './githubActionsCatalog'

const WF = '.github/workflows/ci.yml'
const wf = (body: string, path = WF) => buildProject([{ path, content: body }])
const deps = (p: ReturnType<typeof buildProject>, id: string) => p.nodes.get(id)?.deps.map((d) => `${d.target} (${d.via})`) ?? []
const job = (k: string, path = WF) => `${path}#job.${k}`

describe('detection', () => {
  const yml = 'on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n'
  it('claims workflows under .github/workflows (any prefix) and loose ones by content', () => {
    expect(detectFormat({ path: '.github/workflows/ci.yml', content: yml })).toBe('github-actions')
    expect(detectFormat({ path: 'repo/.github/workflows/ci.yaml', content: yml })).toBe('github-actions')
    expect(detectFormat({ path: 'ci.yml', content: yml })).toBe('github-actions')
    expect(detectFormat({ path: 'x/.github/workflows/reusable.yml', content: 'on:\n  workflow_call:\njobs:\n  a:\n    uses: o/r/.github/workflows/b.yml@v1\n' })).toBe('github-actions')
    expect(detectFormat({ path: '.gitea/workflows/ci.yml', content: yml })).toBe('github-actions')
  })
  it('claims action.yml with runs:', () => {
    expect(detectFormat({ path: '.github/actions/setup/action.yml', content: 'name: x\nruns:\n  using: composite\n  steps: []\n' })).toBe('github-actions')
    expect(detectFormat({ path: 'action.yaml', content: 'name: x\nruns:\n  using: node20\n  main: index.js\n' })).toBe('github-actions')
    expect(detectFormat({ path: 'action.yml', content: 'name: x\ndescription: no runs\n' })).toBeUndefined()
  })
  it('leaves other YAML alone', () => {
    // .github config files that are not workflows
    expect(detectFormat({ path: '.github/dependabot.yml', content: 'version: 2\nupdates: []\n' })).toBeUndefined()
    expect(detectFormat({ path: '.github/workflows/README.yml', content: 'name: only a name\n' })).toBeUndefined()
    // Compose, Kubernetes, GitLab CI, Azure Pipelines, CloudFormation
    expect(detectFormat({ path: 'compose.yaml', content: 'services:\n  web:\n    image: nginx\n' })).toBe('compose')
    expect(detectFormat({ path: 'k8s/deploy.yaml', content: 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: x\n' })).toBe('kubernetes')
    expect(detectFormat({ path: '.gitlab-ci.yml', content: 'stages: [test]\ntest:\n  script: echo\n' })).toBeUndefined()
    expect(detectFormat({ path: 'azure-pipelines.yml', content: 'trigger: [main]\njobs:\n  - job: a\n    pool:\n      vmImage: ubuntu-latest\n' })).toBeUndefined()
    // a CloudFormation template is CloudFormation, never a workflow
    expect(detectFormat({ path: 'template.yaml', content: 'AWSTemplateFormatVersion: "2010-09-09"\nResources:\n  B:\n    Type: AWS::S3::Bucket\n' })).toBe('cloudformation')
    // on: + jobs: but nothing that runs (a random config) outside .github/workflows
    expect(detectFormat({ path: 'cfg.yml', content: 'on: true\njobs:\n  a: 1\n' })).toBeUndefined()
  })
})

describe('workflow graph', () => {
  const p = wf(`name: CI
on:
  push:
    branches: [main]
  schedule:
    - cron: '30 2 * * 1'
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm run lint
  test:
    runs-on: ubuntu-latest
    steps:
      - run: npm test
  build:
    needs: [lint, test]
    runs-on: ubuntu-latest
    outputs:
      version: \${{ steps.v.outputs.version }}
    steps:
      - id: v
        run: echo "version=1" >> "$GITHUB_OUTPUT"
  deploy:
    needs: build
    runs-on: ubuntu-latest
    environment: production
    steps:
      - run: ./deploy.sh \${{ needs.build.outputs.version }}
        env:
          TOKEN: \${{ secrets.DEPLOY_TOKEN }}
`)
  it('reads jobs, triggers and the workflow box', () => {
    expect(p.formats).toEqual(['github-actions'])
    expect(p.errors).toEqual([])
    const box = p.nodes.get(`${WF}#workflow`)!
    expect(box.kind).toBe('module')
    expect(box.expanded).toBe(true)
    expect(box.friendly).toBe('on push · schedule')
    expect(box.notes).toContain('On a schedule: every Monday at 02:30 UTC.')
    expect(p.nodes.get(job('lint'))?.moduleId).toBe(box.id)
    expect(deps(p, box.id)).toEqual([`${WF}#on.push (trigger)`, `${WF}#on.schedule (trigger)`])
    expect(p.verbs).toMatchObject({ upLabel: 'Run workflow', downLabel: '', doing: 'Running' })
  })
  it('turns needs into edges and waves', () => {
    expect(deps(p, job('build'))).toEqual(expect.arrayContaining([`${job('lint')} (needs)`, `${job('test')} (needs)`]))
    expect(p.waves).toEqual([[job('lint'), job('test')], [job('build')], [job('deploy')]])
  })
  it('labels outputs references and links secrets', () => {
    expect(deps(p, job('deploy'))).toEqual(expect.arrayContaining([`${job('build')} (needs)`, `${job('build')} (outputs.version)`, 'gha.secret.DEPLOY_TOKEN (step 1 · ./deploy.sh ${{ needs.build…)']))
    const s = p.nodes.get('gha.secret.DEPLOY_TOKEN')!
    expect(s.secret).toBe(true)
    expect(nodeLabel(p, s.id)).toBe('secrets.DEPLOY_TOKEN')
    expect(nodeLabel(p, job('deploy'))).toBe('ci.yml › deploy')
  })
  it('keeps steps as blocks with their pin and script', () => {
    const lint = p.nodes.get(job('lint'))!
    expect(lint.blocks.map((b) => b.labels[0])).toEqual(['actions/checkout@v4', 'npm run lint'])
    expect(lint.blocks[1].attributes.find((a) => a.name === 'run')).toMatchObject({ expr: '"npm run lint"', line: 12 })
  })
  it('Easy view nests jobs in the workflow box; Detailed shows triggers and secrets', () => {
    const easy = computeView(p, 'easy')
    expect(easy.nodes.find((n) => n.id === job('lint'))?.parent).toBe(`${WF}#workflow`)
    expect(easy.nodes.some((n) => n.id === 'gha.secret.DEPLOY_TOKEN')).toBe(false)
    const detailed = computeView(p, 'detailed')
    expect(detailed.edges.some((e) => e.source === `${WF}#on.push` && e.target === `${WF}#workflow`)).toBe(true)
    expect(detailed.edges.find((e) => e.source === job('build') && e.target === job('deploy'))?.labels).toEqual(['needs', 'outputs.version'])
  })
  it('reports needs on a missing job', () => {
    const bad = wf('on: push\njobs:\n  a:\n    needs: nope\n    runs-on: ubuntu-latest\n    steps: [{ run: x }]\n')
    expect(bad.errors.map((e) => e.message)).toEqual(['Job "a" needs "nope", which is not a job of this workflow.'])
  })
  it('survives broken YAML', () => {
    const bad = wf('on: push\njobs:\n  a: [\n')
    expect(bad.errors.length).toBeGreaterThan(0)
  })
})

describe('matrix', () => {
  it('expands axes with include / exclude like GitHub', () => {
    const m = expandMatrix({ os: ['ubuntu', 'windows'], node: [18, 20], exclude: [{ os: 'windows', node: 18 }], include: [{ os: 'ubuntu', experimental: true }, { os: 'macos', node: 22 }] })
    expect(m.combos).toEqual([
      { os: 'ubuntu', node: 18, experimental: true },
      { os: 'ubuntu', node: 20, experimental: true },
      { os: 'windows', node: 20 },
      { os: 'macos', node: 22 },
    ])
    expect(expandMatrix('${{ fromJSON(needs.a.outputs.m) }}').combos).toBeUndefined()
    expect(expandMatrix({ include: [{ a: 1 }, { a: 2 }] }).combos).toEqual([{ a: 1 }, { a: 2 }])
  })
  const src = (axis: string) => `on: push
jobs:
  test:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        node: ${axis}
    services:
      db:
        image: postgres:16
        env:
          POSTGRES_PASSWORD: hunter2
    steps:
      - run: npm test
  report:
    needs: test
    runs-on: ubuntu-latest
    steps:
      - run: echo done
`
  it('draws a small matrix as a box of runs that the next job waits for', () => {
    const p = wf(src('[18, 20, 22]'))
    const box = p.nodes.get(job('test'))!
    expect(box.kind).toBe('module')
    expect(box.count).toBe('3')
    expect(p.nodes.get(`${job('test')}[1]`)).toMatchObject({ name: 'test (20)', moduleId: box.id })
    expect(p.waves).toEqual([[`${job('test')}[0]`, `${job('test')}[1]`, `${job('test')}[2]`], [job('report')]])
    // the service container is a dependency of the box, its password is masked
    const svc = p.nodes.get(`${job('test')}.service.db`)!
    expect(deps(p, box.id)).toContain(`${svc.id} (services)`)
    expect(svc.category).toBe('database')
    expect(svc.maskLines).toEqual([12])
    expect(svc.attributes.find((a) => a.name === 'env')?.expr).toBe('{"POSTGRES_PASSWORD":"••••"}')
    expect(p.nodes.get(`${WF}#workflow`)?.maskLines).toEqual([12])
  })
  it('keeps a big or dynamic matrix as one job with ×N', () => {
    const big = wf(src(JSON.stringify(Array.from({ length: 13 }, (_, i) => i))))
    expect(big.nodes.get(job('test'))).toMatchObject({ kind: 'resource', count: '13' })
    const dyn = wf(src('${{ fromJSON(vars.NODES) }}'))
    expect(dyn.nodes.get(job('test'))?.count).toBe('matrix')
  })
})

describe('reusable workflows, workflow_run and local actions', () => {
  const files = [
    {
      path: 'repo/.github/workflows/deploy.yml',
      content: `name: Deploy
on:
  workflow_run:
    workflows: [CI]
    types: [completed]
jobs:
  image:
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/setup
  staging:
    needs: image
    uses: ./.github/workflows/reusable.yml
    with:
      env: staging
  external:
    uses: octo/shared/.github/workflows/scan.yml@v1
`,
    },
    { path: 'repo/.github/workflows/reusable.yml', content: 'on:\n  workflow_call:\n    inputs:\n      env: { type: string }\njobs:\n  migrate:\n    runs-on: ubuntu-latest\n    steps: [{ run: "./migrate ${{ inputs.env }}" }]\n  rollout:\n    needs: migrate\n    runs-on: ubuntu-latest\n    steps: [{ run: ./rollout }]\n' },
    { path: 'repo/.github/workflows/ci.yml', content: 'name: CI\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps: [{ run: npm test }]\n' },
    { path: 'repo/.github/actions/setup/action.yml', content: 'name: Setup\nruns:\n  using: composite\n  steps:\n    - run: npm ci\n      shell: bash\n' },
  ]
  const p = buildProject(files)
  const D = 'repo/.github/workflows/deploy.yml'
  it('links a job to the uploaded reusable workflow, and its jobs run inside the call', () => {
    expect(p.errors).toEqual([])
    expect(deps(p, `${D}#job.staging`)).toContain('repo/.github/workflows/reusable.yml#workflow (uses)')
    const order = (id: string) => p.nodes.get(id)?.wave
    expect(order('repo/.github/workflows/reusable.yml#job.migrate')).toBe(order(`${D}#job.image`)! + 1)
    expect(order(`${D}#job.staging`)).toBe(order('repo/.github/workflows/reusable.yml#job.rollout')! + 1)
    expect(deps(p, 'repo/.github/workflows/reusable.yml#job.migrate')).toContain('repo/.github/workflows/reusable.yml#input.env (step 1 · ./migrate ${{ inputs.env }})')
  })
  it('draws a remote reusable workflow as an external node', () => {
    const ext = p.nodes.get('gha.uses.octo/shared/.github/workflows/scan.yml@v1')!
    expect(ext).toMatchObject({ kind: 'resource', creatable: false, kindLabel: 'Reusable workflow' })
    expect(deps(p, `${D}#job.external`)).toEqual([`${ext.id} (uses)`])
  })
  it('workflow_run waits for the other workflow', () => {
    expect(deps(p, `${D}#on.workflow_run`)).toEqual(['repo/.github/workflows/ci.yml#workflow (workflow_run)'])
    expect(p.nodes.get(`${D}#job.image`)!.wave).toBeGreaterThan(p.nodes.get('repo/.github/workflows/ci.yml#job.test')!.wave!)
  })
  it('links steps to a local composite action', () => {
    expect(deps(p, `${D}#job.image`)).toEqual(['repo/.github/actions/setup/action.yml#action (uses (step 1 · ./.github/actions/setup))'])
    expect(p.nodes.get('repo/.github/actions/setup/action.yml#action')).toMatchObject({ friendly: 'Composite action · 1 step', creatable: false })
  })
  it('finds local actions and workflows when only the .github folder (or a sub-folder) was uploaded', () => {
    const q = buildProject([
      { path: 'workflows/ci.yml', content: 'on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ./.github/actions/setup\n  b:\n    uses: ./.github/workflows/reusable.yml\n' },
      { path: 'workflows/reusable.yml', content: 'on: workflow_call\njobs:\n  x:\n    runs-on: ubuntu-latest\n    steps: [{ run: make }]\n' },
      { path: 'actions/setup/action.yml', content: 'name: Setup\nruns:\n  using: composite\n  steps: []\n' },
    ])
    expect(q.unresolved).toEqual([])
    expect(deps(q, 'workflows/ci.yml#job.a')).toEqual(['actions/setup/action.yml#action (uses (step 1 · ./.github/actions/setup))'])
    expect(deps(q, 'workflows/ci.yml#job.b')).toEqual(['workflows/reusable.yml#workflow (uses)'])
  })
  it('reports a local reusable workflow that is missing', () => {
    const r = githubActionsAdapter([{ path: '.github/workflows/a.yml', content: 'on: push\njobs:\n  x:\n    uses: ./.github/workflows/missing.yml\n' }])
    expect(r.unresolved.map((u) => u.ref)).toEqual(['workflow ./.github/workflows/missing.yml (not in the upload)'])
    expect(r.nodes.find((n) => n.id === 'gha.uses..github/workflows/missing.yml')?.friendly).toMatch(/not in the upload/)
  })
})

describe('compare mode', () => {
  it('a changed step version marks the job changed', () => {
    const v = (ref: string) => wf(`on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@${ref}\n  b:\n    runs-on: ubuntu-latest\n    steps: [{ run: make }]\n`)
    const d = diffProjects(v('v3'), v('v4'))
    expect(d.nodes.get(job('a'))?.status).toBe('changed')
    expect(d.nodes.get(job('b'))?.status).toBe('unchanged')
  })
})

describe('masking', () => {
  it('hides secret-looking literals and tokens, keeps ${{ secrets.X }} references', () => {
    const p = wf(`on: push
env:
  API_TOKEN: abc123
  LOG_LEVEL: debug
jobs:
  a:
    runs-on: ubuntu-latest
    env:
      DB_PASSWORD: \${{ secrets.DB_PASSWORD }}
    steps:
      - run: |
          curl -H "Authorization: token ghp_abcdefghijklmnopqrstuvwxyz0123456789" https://api.github.com
`)
    expect(p.nodes.get(`${WF}#env.API_TOKEN`)).toMatchObject({ value: '"••••"', secret: true, maskLines: [3] })
    const a = p.nodes.get(job('a'))!
    expect(a.attributes.find((x) => x.name === 'env')?.expr).toBe('{"DB_PASSWORD":"${{ secrets.DB_PASSWORD }}"}')
    expect(a.maskLines).toEqual([12])
    expect(a.blocks[0].attributes.find((x) => x.name === 'run')?.expr).not.toContain('ghp_')
    expect(p.nodes.get(`${WF}#workflow`)?.maskLines).toEqual([3, 12])
  })
})

describe('catalog helpers', () => {
  it('cron in plain English', () => {
    expect(cronText('0 3 * * *')).toBe('every day at 03:00 UTC')
    expect(cronText('*/15 * * * *')).toBe('every 15 minutes')
    expect(cronText('0 6 * * 1-5')).toBe('Monday to Friday at 06:00 UTC')
    expect(cronText('0 0 1 * *')).toBe('on day 1 of every month at 00:00 UTC')
    expect(cronText('0 * * * *')).toBe('every hour')
    expect(cronText('5 4 * * sun')).toBe('every Sunday at 04:05 UTC')
    expect(cronText('0 0 L * *')).toBe('cron "0 0 L * *" (UTC)')
  })
  it('pins', () => {
    expect(parseUses('actions/checkout@v4')).toMatchObject({ pin: 'tag', firstParty: true })
    expect(parseUses('docker/build-push-action@263435318d21b8e681c14492fe198d362a7d2c83')).toMatchObject({ pin: 'sha', firstParty: false })
    expect(parseUses('some/action@main').pin).toBe('branch')
    expect(parseUses('./.github/actions/x').pin).toBe('local')
    expect(parseUses('docker://alpine:3.20').pin).toBe('docker-tag')
    expect(parseUses('octo/r/.github/workflows/x.yml@v1').workflow).toBe(true)
  })
})
