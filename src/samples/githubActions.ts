import type { SourceFile } from '../core/model/build'

/**
 * GitHub Actions for a small Node.js shop: CI (lint, a test matrix with a Postgres service, build,
 * PR report), a deploy pipeline started when CI succeeds on main (image -> reusable staging deploy ->
 * smoke test -> production environment), a tag-driven release and a composite setup action.
 */
export const githubActionsSample: SourceFile[] = [
  {
    path: '.github/workflows/ci.yml',
    content: `name: CI

on:
  push:
    branches: [main]
  pull_request:
    branches: [main]
    paths:
      - 'src/**'
      - 'package.json'
      - 'pnpm-lock.yaml'
  schedule:
    - cron: '0 3 * * 1-5'
  workflow_dispatch:

permissions:
  contents: read

concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: true

env:
  NODE_OPTIONS: --max-old-space-size=4096
  TURBO_TELEMETRY_DISABLED: 1

jobs:
  lint:
    name: Lint & typecheck
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4
      - uses: ./.github/actions/setup-node-pnpm
      - run: pnpm lint
      - run: pnpm typecheck

  test:
    name: Unit tests
    runs-on: ubuntu-latest
    timeout-minutes: 20
    strategy:
      fail-fast: false
      matrix:
        node: [20, 22, 24]
    services:
      postgres:
        image: postgres:16-alpine
        env:
          POSTGRES_USER: app
          POSTGRES_PASSWORD: postgres
          POSTGRES_DB: app_test
        ports:
          - 5432:5432
        options: >-
          --health-cmd "pg_isready -U app"
          --health-interval 5s
          --health-retries 10
    env:
      DATABASE_URL: postgres://app@localhost:5432/app_test
    steps:
      - uses: actions/checkout@v4
      - uses: ./.github/actions/setup-node-pnpm
        with:
          node-version: \${{ matrix.node }}
      - name: Run tests
        run: pnpm test -- --coverage
      - name: Upload coverage
        if: matrix.node == 22
        uses: codecov/codecov-action@v5
        with:
          token: \${{ secrets.CODECOV_TOKEN }}

  build:
    name: Build
    needs: [lint, test]
    runs-on: ubuntu-latest
    outputs:
      version: \${{ steps.meta.outputs.version }}
    steps:
      - uses: actions/checkout@v4
      - uses: ./.github/actions/setup-node-pnpm
      - name: Work out the version
        id: meta
        run: echo "version=$(node -p "require('./package.json').version")-\${GITHUB_SHA::7}" >> "$GITHUB_OUTPUT"
      - run: pnpm build
      - uses: actions/upload-artifact@v4
        with:
          name: dist-\${{ steps.meta.outputs.version }}
          path: dist/
          retention-days: 7

  report:
    name: Bundle size report
    needs: build
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    permissions:
      pull-requests: write
    steps:
      - uses: actions/download-artifact@v4
        with:
          name: dist-\${{ needs.build.outputs.version }}
          path: dist/
      - name: Comment on the pull request
        uses: actions/github-script@v7
        with:
          script: |
            const { execSync } = require('child_process')
            const size = execSync('du -sh dist').toString().split('\\t')[0]
            await github.rest.issues.createComment({
              ...context.repo,
              issue_number: context.issue.number,
              body: 'Bundle size: ' + size,
            })
`,
  },
  {
    path: '.github/workflows/deploy.yml',
    content: `name: Deploy

on:
  workflow_run:
    workflows: [CI]
    types: [completed]
    branches: [main]
  workflow_dispatch:
    inputs:
      environment:
        description: Where to deploy
        type: choice
        options: [staging, production]
        default: staging

permissions:
  contents: read
  id-token: write

concurrency:
  group: deploy-\${{ inputs.environment || 'staging' }}
  cancel-in-progress: false

env:
  AWS_REGION: eu-west-1
  ECR_REPOSITORY: shop/web

jobs:
  image:
    name: Build & push image
    if: github.event_name == 'workflow_dispatch' || github.event.workflow_run.conclusion == 'success'
    runs-on: ubuntu-latest
    outputs:
      image: \${{ steps.ecr.outputs.registry }}/shop/web:\${{ github.sha }}
    steps:
      - uses: actions/checkout@v4
      - name: AWS credentials (OIDC)
        uses: aws-actions/configure-aws-credentials@b47578312673ae6fa5b5096b330d9fbac3d116df # v4.2.1
        with:
          role-to-assume: \${{ vars.AWS_DEPLOY_ROLE_ARN }}
          aws-region: \${{ env.AWS_REGION }}
      - id: ecr
        uses: aws-actions/amazon-ecr-login@062b18b96a7aff071d4dc91bc00c4c1a7945b076 # v2.0.1
      - uses: docker/setup-buildx-action@e468171a9de216ec08956ac3ada2f0791b6bd435 # v3.11.1
      - name: Build and push
        uses: docker/build-push-action@263435318d21b8e681c14492fe198d362a7d2c83 # v6.18.0
        with:
          context: .
          push: true
          tags: \${{ steps.ecr.outputs.registry }}/\${{ env.ECR_REPOSITORY }}:\${{ github.sha }}
          cache-from: type=gha
          cache-to: type=gha,mode=max

  staging:
    name: Deploy to staging
    needs: image
    uses: ./.github/workflows/reusable-deploy.yml
    with:
      environment: staging
      image: \${{ needs.image.outputs.image }}
    secrets: inherit

  smoke:
    name: Smoke test staging
    needs: staging
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - name: Health check
        run: curl --fail --retry 5 --retry-delay 10 https://staging.shop.example.com/healthz

  production:
    name: Deploy to production
    needs: [image, smoke]
    if: github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    timeout-minutes: 15
    environment:
      name: production
      url: https://shop.example.com
    steps:
      - name: AWS credentials (OIDC)
        uses: aws-actions/configure-aws-credentials@b47578312673ae6fa5b5096b330d9fbac3d116df # v4.2.1
        with:
          role-to-assume: \${{ vars.AWS_DEPLOY_ROLE_ARN }}
          aws-region: \${{ env.AWS_REGION }}
      - name: Roll out
        env:
          IMAGE: \${{ needs.image.outputs.image }}
        run: |
          ./scripts/render-task-def.sh "$IMAGE" > task-def.json
          ARN=$(aws ecs register-task-definition --cli-input-json file://task-def.json --query 'taskDefinition.taskDefinitionArn' --output text)
          aws ecs update-service --cluster shop --service web --task-definition "$ARN"
          aws ecs wait services-stable --cluster shop --services web
`,
  },
  {
    path: '.github/workflows/reusable-deploy.yml',
    content: `name: Deploy (reusable)

on:
  workflow_call:
    inputs:
      environment:
        type: string
        required: true
      image:
        type: string
        required: true
    secrets:
      SLACK_WEBHOOK_URL:
        required: false

permissions:
  contents: read
  id-token: write

jobs:
  migrate:
    name: Database migrations
    runs-on: ubuntu-latest
    environment: \${{ inputs.environment }}
    steps:
      - uses: actions/checkout@v4
      - uses: aws-actions/configure-aws-credentials@b47578312673ae6fa5b5096b330d9fbac3d116df # v4.2.1
        with:
          role-to-assume: \${{ vars.AWS_DEPLOY_ROLE_ARN }}
          aws-region: eu-west-1
      - name: Migrate
        env:
          IMAGE: \${{ inputs.image }}
        run: ./scripts/migrate.sh "$IMAGE"

  rollout:
    name: Roll out
    needs: migrate
    runs-on: ubuntu-latest
    environment:
      name: \${{ inputs.environment }}
      url: https://\${{ inputs.environment }}.shop.example.com
    steps:
      - uses: actions/checkout@v4
      - uses: aws-actions/configure-aws-credentials@b47578312673ae6fa5b5096b330d9fbac3d116df # v4.2.1
        with:
          role-to-assume: \${{ vars.AWS_DEPLOY_ROLE_ARN }}
          aws-region: eu-west-1
      - name: Update the ECS service
        env:
          IMAGE: \${{ inputs.image }}
          TARGET_ENV: \${{ inputs.environment }}
        run: ./scripts/rollout.sh "$TARGET_ENV" "$IMAGE"
      - name: Notify Slack
        if: always()
        uses: slackapi/slack-github-action@v2
        with:
          webhook: \${{ secrets.SLACK_WEBHOOK_URL }}
          webhook-type: incoming-webhook
          payload: |
            text: "Deploy of \${{ inputs.image }} to \${{ inputs.environment }}: \${{ job.status }}"
`,
  },
  {
    path: '.github/workflows/release.yml',
    content: `name: Release

on:
  push:
    tags: ['v*.*.*']

permissions:
  contents: write
  id-token: write

jobs:
  verify:
    name: Verify the tag
    runs-on: ubuntu-latest
    outputs:
      version: \${{ steps.v.outputs.version }}
    steps:
      - uses: actions/checkout@v4
      - id: v
        run: |
          VERSION="\${GITHUB_REF_NAME#v}"
          test "$VERSION" = "$(node -p "require('./package.json').version")"
          echo "version=$VERSION" >> "$GITHUB_OUTPUT"

  publish:
    name: Publish to npm
    needs: verify
    runs-on: ubuntu-latest
    environment: npm
    steps:
      - uses: actions/checkout@v4
      - uses: ./.github/actions/setup-node-pnpm
        with:
          registry-url: https://registry.npmjs.org
      - run: pnpm publish --no-git-checks --provenance
        env:
          NODE_AUTH_TOKEN: \${{ secrets.NPM_TOKEN }}

  github-release:
    name: GitHub release
    needs: [verify, publish]
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: softprops/action-gh-release@v2
        with:
          name: v\${{ needs.verify.outputs.version }}
          generate_release_notes: true
`,
  },
  {
    path: '.github/actions/setup-node-pnpm/action.yml',
    content: `name: Set up Node.js and pnpm
description: Installs pnpm and Node.js, restores the pnpm store and installs dependencies.

inputs:
  node-version:
    description: Node.js version
    default: '22'
  registry-url:
    description: npm registry to publish to
    required: false

runs:
  using: composite
  steps:
    - uses: pnpm/action-setup@v4
    - uses: actions/setup-node@v4
      with:
        node-version: \${{ inputs.node-version }}
        cache: pnpm
        registry-url: \${{ inputs.registry-url }}
    - name: Install dependencies
      run: pnpm install --frozen-lockfile
      shell: bash
`,
  },
]
