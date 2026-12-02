import type { SourceFile } from '../core/model/build'

export const dockerSample: SourceFile[] = [
  {
    path: 'compose.yaml',
    content: `name: shop

services:
  proxy:
    image: nginx:1.27-alpine
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - ./nginx.conf:/etc/nginx/nginx.conf:ro
    depends_on:
      - web
      - api
    networks: [frontend]
    restart: unless-stopped

  web:
    build:
      context: ./web
      target: runtime
    environment:
      API_URL: http://api:3000
    networks: [frontend]

  api:
    build: ./api
    environment:
      DATABASE_URL: postgres://shop:\${POSTGRES_PASSWORD}@db:5432/shop
      REDIS_URL: redis://cache:6379
      JWT_SECRET: \${JWT_SECRET:?set JWT_SECRET in .env}
      LOG_LEVEL: \${LOG_LEVEL:-info}
    depends_on:
      db:
        condition: service_healthy
      cache:
        condition: service_started
      migrate:
        condition: service_completed_successfully
    networks: [frontend, backend]
    deploy:
      replicas: 2

  migrate:
    build: ./api
    command: ["npm", "run", "migrate"]
    environment:
      DATABASE_URL: postgres://shop:\${POSTGRES_PASSWORD}@db:5432/shop
    depends_on:
      db:
        condition: service_healthy
    networks: [backend]

  worker:
    build: ./api
    command: ["node", "dist/worker.js"]
    environment:
      REDIS_URL: redis://cache:6379
    depends_on: [cache, db]
    networks: [backend]

  db:
    image: postgres:16
    environment:
      POSTGRES_USER: shop
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD}
    volumes:
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U shop"]
      interval: 5s
      retries: 10
    networks: [backend]

  cache:
    image: redis:7-alpine
    volumes:
      - redisdata:/data
    networks: [backend]

  prometheus:
    image: prom/prometheus:v2.53.0
    ports:
      - "9090:9090"
    networks: [backend]
    profiles: [monitoring]

networks:
  frontend:
  backend:
    internal: true

volumes:
  pgdata:
  redisdata:
`,
  },
  {
    path: '.env',
    content: `POSTGRES_PASSWORD=change-me
JWT_SECRET=dev-only-secret
`,
  },
  {
    path: 'api/Dockerfile',
    content: `# syntax=docker/dockerfile:1.7
ARG NODE_VERSION=20

FROM node:\${NODE_VERSION}-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci

FROM deps AS build
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM deps AS test
COPY . .
RUN npm test

FROM gcr.io/distroless/nodejs20-debian12 AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
EXPOSE 3000
USER nonroot
CMD ["dist/server.js"]
`,
  },
  {
    path: 'web/Dockerfile',
    content: `FROM node:20-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
ARG PUBLIC_API_URL=/api
RUN PUBLIC_API_URL=\${PUBLIC_API_URL} npm run build

FROM nginx:1.27-alpine AS runtime
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
`,
  },
]
