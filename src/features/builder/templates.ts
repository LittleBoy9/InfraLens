/**
 * Components that can be dragged onto the builder canvas.
 *
 * `perf` figures are rough per-replica defaults for the load-test model
 * (requests/second one container handles, and its own latency). They are
 * starting points: users should calibrate them against their own app.
 */
import type { Category } from '../../core/model/catalog'

export type Role = 'proxy' | 'app' | 'worker' | 'db' | 'cache' | 'queue' | 'storage' | 'monitor'

export interface Template {
  id: string
  label: string
  group: 'Entry' | 'Apps' | 'Data' | 'Messaging' | 'Observability'
  icon: string
  category: Category
  role: Role
  description: string
  image?: string
  /** built from ./<service-name> with a starter Dockerfile */
  build?: 'node' | 'python' | 'go' | 'static'
  containerPort?: number
  /** default published host port (entry points only) */
  publish?: number
  env?: Record<string, string>
  /** env keys whose value is a generated secret: key -> variable suffix */
  secrets?: Record<string, string>
  command?: string
  volumeMount?: string
  healthcheck?: string[]
  perf: { capacity: number; latencyMs: number }
  /**
   * env var given to services that connect to this one. Substituted: {name} (service name),
   * {secret:SUFFIX} (reference to the generated secret), {env:KEY} (the callee's own env value).
   * `healthcheck` entries may use {env:KEY} and {port} (the service's container port).
   */
  connect?: { key: string; value: string }
}

export const TEMPLATES: Template[] = [
  {
    id: 'nginx',
    label: 'Reverse proxy (NGINX)',
    group: 'Entry',
    icon: 'Shuffle',
    category: 'loadbalancer',
    role: 'proxy',
    description: 'The front door: receives traffic on a public port and forwards it to the apps behind it. Lets you run several replicas of an app.',
    image: 'nginx:1.27-alpine',
    containerPort: 80,
    publish: 80,
    // 127.0.0.1, not localhost: Alpine's wget tries ::1 first and nginx only listens on IPv4
    healthcheck: ['CMD', 'wget', '-qO-', 'http://127.0.0.1:{port}/healthz'],
    perf: { capacity: 8000, latencyMs: 1 },
  },
  {
    id: 'web',
    label: 'Web frontend (static)',
    group: 'Apps',
    icon: 'Globe',
    category: 'container',
    role: 'app',
    description: 'A static web frontend (React, Vue, …) built and served by NGINX.',
    build: 'static',
    containerPort: 80,
    perf: { capacity: 5000, latencyMs: 2 },
  },
  {
    id: 'node-api',
    label: 'Node.js API',
    group: 'Apps',
    icon: 'Server',
    category: 'container',
    role: 'app',
    description: 'A Node.js HTTP API built from ./<name>.',
    build: 'node',
    containerPort: 3000,
    env: { NODE_ENV: 'production', PORT: '3000' },
    perf: { capacity: 600, latencyMs: 20 },
  },
  {
    id: 'python-api',
    label: 'Python API',
    group: 'Apps',
    icon: 'Server',
    category: 'container',
    role: 'app',
    description: 'A Python HTTP API (FastAPI/Flask with gunicorn/uvicorn) built from ./<name>.',
    build: 'python',
    containerPort: 8000,
    perf: { capacity: 350, latencyMs: 30 },
  },
  {
    id: 'go-api',
    label: 'Go API',
    group: 'Apps',
    icon: 'Server',
    category: 'container',
    role: 'app',
    description: 'A Go HTTP API built from ./<name>.',
    build: 'go',
    containerPort: 8080,
    perf: { capacity: 2500, latencyMs: 6 },
  },
  {
    id: 'image',
    label: 'Any image',
    group: 'Apps',
    icon: 'Container',
    category: 'container',
    role: 'app',
    description: 'Run any existing container image.',
    image: 'ghcr.io/your-org/your-app:1.0.0',
    containerPort: 8080,
    perf: { capacity: 500, latencyMs: 20 },
  },
  {
    id: 'worker',
    label: 'Background worker',
    group: 'Apps',
    icon: 'Cog',
    category: 'container',
    role: 'worker',
    description: 'Processes jobs in the background (from a queue or cache). Not reachable over HTTP.',
    build: 'node',
    command: 'node dist/worker.js',
    perf: { capacity: 200, latencyMs: 50 },
  },
  {
    id: 'postgres',
    label: 'PostgreSQL',
    group: 'Data',
    icon: 'Database',
    category: 'database',
    role: 'db',
    description: 'Relational database. Data is kept in a named volume.',
    image: 'postgres:16',
    containerPort: 5432,
    env: { POSTGRES_USER: 'app', POSTGRES_DB: 'app' },
    secrets: { POSTGRES_PASSWORD: 'PASSWORD' },
    volumeMount: '/var/lib/postgresql/data',
    healthcheck: ['CMD-SHELL', 'pg_isready -U {env:POSTGRES_USER} -d {env:POSTGRES_DB}'],
    perf: { capacity: 3000, latencyMs: 3 },
    connect: { key: 'DATABASE_URL', value: 'postgres://{env:POSTGRES_USER}:{secret:PASSWORD}@{name}:5432/{env:POSTGRES_DB}' },
  },
  {
    id: 'mysql',
    label: 'MySQL',
    group: 'Data',
    icon: 'Database',
    category: 'database',
    role: 'db',
    description: 'Relational database. Data is kept in a named volume.',
    image: 'mysql:8.4',
    containerPort: 3306,
    env: { MYSQL_DATABASE: 'app', MYSQL_USER: 'app' },
    secrets: { MYSQL_PASSWORD: 'PASSWORD', MYSQL_ROOT_PASSWORD: 'ROOT_PASSWORD' },
    volumeMount: '/var/lib/mysql',
    healthcheck: ['CMD', 'mysqladmin', 'ping', '-h', 'localhost'],
    perf: { capacity: 2500, latencyMs: 4 },
    connect: { key: 'DATABASE_URL', value: 'mysql://{env:MYSQL_USER}:{secret:PASSWORD}@{name}:3306/{env:MYSQL_DATABASE}' },
  },
  {
    id: 'mongo',
    label: 'MongoDB',
    group: 'Data',
    icon: 'Database',
    category: 'database',
    role: 'db',
    description: 'Document database. Data is kept in a named volume.',
    image: 'mongo:7',
    containerPort: 27017,
    env: { MONGO_INITDB_ROOT_USERNAME: 'app' },
    secrets: { MONGO_INITDB_ROOT_PASSWORD: 'PASSWORD' },
    volumeMount: '/data/db',
    healthcheck: ['CMD', 'mongosh', '--quiet', '--eval', "db.adminCommand('ping')"],
    perf: { capacity: 3500, latencyMs: 3 },
    connect: { key: 'MONGO_URL', value: 'mongodb://{env:MONGO_INITDB_ROOT_USERNAME}:{secret:PASSWORD}@{name}:27017' },
  },
  {
    id: 'redis',
    label: 'Redis cache',
    group: 'Data',
    icon: 'Zap',
    category: 'database',
    role: 'cache',
    description: 'In-memory cache / key-value store. Very fast; often put in front of a database.',
    image: 'redis:7-alpine',
    containerPort: 6379,
    volumeMount: '/data',
    healthcheck: ['CMD', 'redis-cli', 'ping'],
    perf: { capacity: 60000, latencyMs: 0.5 },
    connect: { key: 'REDIS_URL', value: 'redis://{name}:6379' },
  },
  {
    id: 'minio',
    label: 'Object storage (MinIO)',
    group: 'Data',
    icon: 'HardDrive',
    category: 'storage',
    role: 'storage',
    description: 'S3-compatible object storage for files and uploads.',
    image: 'minio/minio:RELEASE.2024-10-13T13-34-11Z',
    command: 'server /data',
    containerPort: 9000,
    env: { MINIO_ROOT_USER: 'app' },
    secrets: { MINIO_ROOT_PASSWORD: 'PASSWORD' },
    volumeMount: '/data',
    healthcheck: ['CMD', 'mc', 'ready', 'local'],
    perf: { capacity: 1200, latencyMs: 12 },
    connect: { key: 'S3_ENDPOINT', value: 'http://{name}:9000' },
  },
  {
    id: 'rabbitmq',
    label: 'RabbitMQ',
    group: 'Messaging',
    icon: 'MessageSquare',
    category: 'messaging',
    role: 'queue',
    description: 'Message broker: apps publish jobs, workers consume them.',
    image: 'rabbitmq:3.13-management-alpine',
    containerPort: 5672,
    env: { RABBITMQ_DEFAULT_USER: 'app' },
    secrets: { RABBITMQ_DEFAULT_PASS: 'PASSWORD' },
    volumeMount: '/var/lib/rabbitmq',
    healthcheck: ['CMD', 'rabbitmq-diagnostics', '-q', 'ping'],
    perf: { capacity: 20000, latencyMs: 1 },
    connect: { key: 'AMQP_URL', value: 'amqp://{env:RABBITMQ_DEFAULT_USER}:{secret:PASSWORD}@{name}:5672' },
  },
  {
    id: 'nats',
    label: 'NATS',
    group: 'Messaging',
    icon: 'MessageSquare',
    category: 'messaging',
    role: 'queue',
    description: 'Lightweight, very fast messaging.',
    image: 'nats:2.10-alpine',
    containerPort: 4222,
    perf: { capacity: 100000, latencyMs: 0.3 },
    connect: { key: 'NATS_URL', value: 'nats://{name}:4222' },
  },
  {
    id: 'prometheus',
    label: 'Prometheus',
    group: 'Observability',
    icon: 'Activity',
    category: 'monitoring',
    role: 'monitor',
    description: 'Collects metrics from your services.',
    image: 'prom/prometheus:v2.54.1',
    containerPort: 9090,
    publish: 9090,
    volumeMount: '/prometheus',
    perf: { capacity: 1000, latencyMs: 5 },
  },
  {
    id: 'grafana',
    label: 'Grafana',
    group: 'Observability',
    icon: 'ChartBar',
    category: 'monitoring',
    role: 'monitor',
    description: 'Dashboards for your metrics.',
    image: 'grafana/grafana:11.2.0',
    containerPort: 3000,
    publish: 3000,
    secrets: { GF_SECURITY_ADMIN_PASSWORD: 'ADMIN_PASSWORD' },
    volumeMount: '/var/lib/grafana',
    perf: { capacity: 500, latencyMs: 10 },
    connect: { key: 'GRAFANA_URL', value: 'http://{name}:3000' },
  },
]

export const templateById = (id: string) => TEMPLATES.find((t) => t.id === id) ?? TEMPLATES[0]

/** Stateful services do not scale by adding Compose replicas */
export const isStateful = (role: Role) => role === 'db' || role === 'cache' || role === 'queue' || role === 'storage' || role === 'monitor'

export const STARTER_DOCKERFILES: Record<NonNullable<Template['build']>, (port?: number) => string> = {
  node: (port) => `# Starter Dockerfile generated by InfraLens: adjust to your app
FROM node:20-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build --if-present && npm prune --omit=dev

FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app ./
USER node
${port ? `EXPOSE ${port}\n` : ''}CMD ["node", "dist/index.js"]
`,
  python: (port) => `# Starter Dockerfile generated by InfraLens: adjust to your app
FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
${port ? `EXPOSE ${port}\n` : ''}CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "${port ?? 8000}", "--workers", "2"]
`,
  go: (port) => `# Starter Dockerfile generated by InfraLens: adjust to your app
FROM golang:1.23-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -o /out/app .

FROM gcr.io/distroless/static-debian12
COPY --from=build /out/app /app
${port ? `EXPOSE ${port}\n` : ''}USER nonroot
ENTRYPOINT ["/app"]
`,
  static: (port = 80) => `# Starter Dockerfile generated by InfraLens: adjust to your app
FROM node:20-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM nginx:1.27-alpine
COPY --from=build /app/dist /usr/share/nginx/html
${port !== 80 ? `# serve on port ${port} instead of nginx's default 80
RUN sed -i -E 's/listen([[:space:]]+)(\\[::\\]:)?80;/listen\\1\\2${port};/' /etc/nginx/conf.d/default.conf
` : ''}EXPOSE ${port}
`,
}
