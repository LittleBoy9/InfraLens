import { describe, expect, it } from 'vitest'
import { buildProject } from '../model/build'
import { runChecks } from './index'
import { githubActionsSample } from '../../samples/githubActions'

const WF = '.github/workflows/ci.yml'
const findings = (content: string, ruleId: string, path = WF) => runChecks(buildProject([{ path, content }])).filter((f) => f.ruleId === ruleId)
const job = (steps: string, extra = '', on = 'push') => `on: ${on}\npermissions:\n  contents: read\njobs:\n  a:\n    runs-on: ubuntu-latest\n${extra}    steps:\n${steps.replace(/^/gm, '      ')}\n`

describe('sample', () => {
  it('only third-party actions on tags (each warranted)', () => {
    expect(runChecks(buildProject(githubActionsSample)).map((f) => `${f.severity} ${f.ruleId} ${f.nodeId}:${f.line}`)).toEqual([
      'low gha-unpinned-action .github/actions/setup-node-pnpm/action.yml#action:15',
      'low gha-unpinned-action .github/workflows/ci.yml#job.test:70',
      'low gha-unpinned-action .github/workflows/release.yml#job.github-release:45',
      'low gha-unpinned-action .github/workflows/reusable-deploy.yml#job.rollout:56',
    ])
  })
})

describe('pull_request_target + checkout of the PR head', () => {
  const steps = '- uses: actions/checkout@v4\n  with:\n    ref: ${{ github.event.pull_request.head.sha }}\n- run: npm ci && npm test'
  it('flags it', () => {
    const f = findings(job(steps, '', 'pull_request_target'), 'gha-pr-target-checkout')
    expect(f.map((x) => [x.severity, x.nodeId, x.line])).toEqual([['high', `${WF}#job.a`, 8]])
    expect(findings(job('- run: gh pr checkout ${{ github.event.number }}', '', 'pull_request_target'), 'gha-pr-target-checkout')).toHaveLength(1)
  })
  it('not for pull_request, or a checkout of the base', () => {
    expect(findings(job(steps, '', 'pull_request'), 'gha-pr-target-checkout')).toEqual([])
    expect(findings(job('- uses: actions/checkout@v4\n- run: ./label.sh', '', 'pull_request_target'), 'gha-pr-target-checkout')).toEqual([])
  })
})

describe('script injection', () => {
  it('flags user-controlled context in run: and github-script', () => {
    const f = findings(job('- run: |\n    echo "checking"\n    echo "${{ github.event.pull_request.title }}"\n- uses: actions/github-script@v7\n  with:\n    script: console.log("${{ github.event.comment.body }}")', '', 'pull_request'), 'gha-script-injection')
    expect(f.map((x) => [x.severity, x.line, x.title])).toEqual([
      ['high', 10, 'Untrusted github.event.pull_request.title in a script'],
      ['high', 11, 'Untrusted github.event.comment.body in a script'],
    ])
    expect(findings(job('- run: git push origin ${{ github.head_ref }}'), 'gha-script-injection')).toHaveLength(1)
  })
  it('not for env indirection or trusted context', () => {
    expect(findings(job('- run: echo "$TITLE"\n  env:\n    TITLE: ${{ github.event.pull_request.title }}\n- run: echo ${{ github.sha }} ${{ github.event.pull_request.number }}'), 'gha-script-injection')).toEqual([])
  })
})

describe('unpinned actions', () => {
  it('third-party tag = low, branch = medium, docker tag = low', () => {
    const f = findings(job('- uses: softprops/action-gh-release@v2\n- uses: some/action@main\n- uses: docker://alpine:3.20'), 'gha-unpinned-action')
    expect(f.map((x) => [x.severity, x.line])).toEqual([['medium', 9], ['low', 8], ['low', 10]])
    expect(findings('on: push\npermissions: {}\njobs:\n  x:\n    uses: octo/shared/.github/workflows/scan.yml@main\n', 'gha-unpinned-action').map((x) => x.severity)).toEqual(['medium'])
  })
  it('not for SHAs, GitHub\'s own actions, local actions or digests', () => {
    expect(findings(job('- uses: actions/checkout@v4\n- uses: github/codeql-action/init@v3\n- uses: ./.github/actions/setup\n- uses: docker/build-push-action@263435318d21b8e681c14492fe198d362a7d2c83\n- uses: docker://alpine@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'), 'gha-unpinned-action')).toEqual([])
  })
})

describe('permissions', () => {
  it('write-all at workflow or job level', () => {
    const f = findings('on: push\npermissions: write-all\njobs:\n  a:\n    runs-on: ubuntu-latest\n    permissions: write-all\n    steps: [{ run: x }]\n', 'gha-write-all')
    expect(f.map((x) => [x.severity, x.nodeId, x.line])).toEqual([['medium', `${WF}#workflow`, 2], ['medium', `${WF}#job.a`, 6]])
    expect(findings(job('- run: x'), 'gha-write-all')).toEqual([])
  })
  it('missing top-level permissions = low, unless every job sets them or it is only reusable', () => {
    expect(findings('on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: [{ run: x }]\n', 'gha-no-permissions').map((x) => [x.severity, x.nodeId, x.line])).toEqual([['low', `${WF}#workflow`, 1]])
    expect(findings('on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    permissions: { contents: read }\n    steps: [{ run: x }]\n', 'gha-no-permissions')).toEqual([])
    expect(findings('on: workflow_call\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: [{ run: x }]\n', 'gha-no-permissions')).toEqual([])
    expect(findings(job('- run: x'), 'gha-no-permissions')).toEqual([])
  })
})

describe('secret echo', () => {
  it('flags printing a secret, directly or through env', () => {
    const f = findings(job('- run: echo "token is ${{ secrets.API_TOKEN }}"\n- run: |\n    set -e\n    printf "%s" "$NPM_TOKEN"\n  env:\n    NPM_TOKEN: ${{ secrets.NPM_TOKEN }}'), 'gha-secret-echo')
    expect(f.map((x) => [x.severity, x.line])).toEqual([['medium', 8], ['medium', 11]])
  })
  it('not when piped into a tool or written to a file', () => {
    expect(findings(job('- run: echo "${{ secrets.REGISTRY_TOKEN }}" | docker login ghcr.io -u me --password-stdin\n- run: echo "$KEY" > key.pem\n  env:\n    KEY: ${{ secrets.SSH_KEY }}\n- run: echo "deploying"'), 'gha-secret-echo')).toEqual([])
  })
})

describe('self-hosted runner on a public trigger', () => {
  const sh = (on: string) => `on: ${on}\npermissions: {}\njobs:\n  a:\n    runs-on: [self-hosted, linux]\n    steps: [{ run: make }]\n`
  it('flags pull_request / issue_comment', () => {
    expect(findings(sh('pull_request'), 'gha-self-hosted-public').map((x) => [x.severity, x.line])).toEqual([['medium', 5]])
    expect(findings(sh('[push, issue_comment]'), 'gha-self-hosted-public')).toHaveLength(1)
  })
  it('not for push / schedule / dispatch', () => {
    expect(findings(sh('[push, workflow_dispatch]'), 'gha-self-hosted-public')).toEqual([])
  })
})

describe('secrets written into the workflow', () => {
  it('flags literal secret env / with values and token-shaped strings', () => {
    const f = findings(`on: push
permissions: {}
env:
  API_TOKEN: abc123def
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - uses: some/deploy@0123456789abcdef0123456789abcdef01234567
        with:
          password: hunter2
      - run: |
          curl -H "Authorization: token ghp_abcdefghijklmnopqrstuvwxyz0123456789" https://api.github.com
`, 'gha-literal-secret')
    expect(f.map((x) => [x.severity, x.nodeId, x.line])).toEqual([
      ['high', `${WF}#workflow`, 4],
      ['high', `${WF}#job.a`, 11],
      ['high', `${WF}#job.a`, 13],
    ])
  })
  it('not for references, flags or service-container test passwords', () => {
    expect(findings(`on: push
permissions: {}
env:
  API_TOKEN: \${{ secrets.API_TOKEN }}
  TOKEN_TTL: 3600
jobs:
  a:
    runs-on: ubuntu-latest
    services:
      db:
        image: postgres:16
        env:
          POSTGRES_PASSWORD: postgres
    steps:
      - run: make
        env:
          DB_PASSWORD: \${{ secrets.DB_PASSWORD }}
`, 'gha-literal-secret')).toEqual([])
  })
})
