import type { SourceFile } from '../core/model/build'

/** Kustomize: one base (API Deployment + Service + generated ConfigMap) and two overlays (prod, staging). */
export const kustomizeSample: SourceFile[] = [
  {
    path: 'base/kustomization.yaml',
    content: `apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - deployment.yaml
  - service.yaml
commonLabels:
  app: shop-api
configMapGenerator:
  - name: api-config
    literals:
      - LOG_LEVEL=info
      - PORT=8080
`,
  },
  {
    path: 'base/deployment.yaml',
    content: `apiVersion: apps/v1
kind: Deployment
metadata:
  name: api
spec:
  replicas: 1
  template:
    spec:
      containers:
        - name: api
          image: ghcr.io/example/shop-api:1.0.0
          ports:
            - containerPort: 8080
          envFrom:
            - configMapRef:
                name: api-config
          env:
            - name: NODE_ENV
              value: production
`,
  },
  {
    path: 'base/service.yaml',
    content: `apiVersion: v1
kind: Service
metadata:
  name: api
spec:
  ports:
    - port: 80
      targetPort: 8080
`,
  },
  {
    path: 'overlays/prod/kustomization.yaml',
    content: `apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
namespace: prod
namePrefix: prod-
resources:
  - ../../base
  - namespace.yaml
  - ingress.yaml
labels:
  - pairs:
      env: prod
replicas:
  - name: api
    count: 4
images:
  - name: ghcr.io/example/shop-api
    newTag: 1.0.3
configMapGenerator:
  - name: api-config
    behavior: merge
    literals:
      - LOG_LEVEL=warn
secretGenerator:
  - name: api-secrets
    envs:
      - secrets.env
patches:
  - path: resources.yaml
  - target:
      kind: Deployment
      name: api
    patch: |-
      - op: add
        path: /spec/template/spec/containers/0/envFrom/-
        value:
          secretRef:
            name: api-secrets
`,
  },
  {
    path: 'overlays/prod/namespace.yaml',
    content: `apiVersion: v1
kind: Namespace
metadata:
  name: prod
`,
  },
  {
    path: 'overlays/prod/ingress.yaml',
    content: `apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: api
spec:
  rules:
    - host: shop.example.com
      http:
        paths:
          - path: /api
            pathType: Prefix
            backend:
              service:
                name: api
                port:
                  number: 80
`,
  },
  {
    path: 'overlays/prod/resources.yaml',
    content: `apiVersion: apps/v1
kind: Deployment
metadata:
  name: api
spec:
  template:
    spec:
      containers:
        - name: api
          resources:
            requests:
              cpu: 250m
              memory: 256Mi
            limits:
              memory: 512Mi
`,
  },
  {
    path: 'overlays/prod/secrets.env',
    content: `# example values only
DATABASE_URL=postgres://shop@db.prod.svc:5432/shop
`,
  },
  {
    path: 'overlays/staging/kustomization.yaml',
    content: `apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
namespace: staging
nameSuffix: -staging
resources:
  - ../../base
images:
  - name: ghcr.io/example/shop-api
    newTag: 1.1.0-rc.1
patchesStrategicMerge:
  - debug.yaml
`,
  },
  {
    path: 'overlays/staging/debug.yaml',
    content: `apiVersion: apps/v1
kind: Deployment
metadata:
  name: api
spec:
  template:
    spec:
      containers:
        - name: api
          env:
            - name: NODE_ENV
              value: staging
            - name: DEBUG
              value: "shop:*"
`,
  },
]
