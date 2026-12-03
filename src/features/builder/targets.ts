/**
 * Builder targets: what the canvas generates. The canvas, palette, inspector
 * shell, Files / Problems tabs, undo and share links are shared; each target
 * brings its palette, generator, validator, starter and wording.
 */
import { ensureSecrets, generate, newService, starterDesign, type Design, type Generated, type Service, type TargetId } from './design'
import { validate, type Issue } from './validate'
import { TEMPLATES } from './templates'
import type { Category } from '../../core/model/catalog'
import { AWS_GROUPS, AWS_TEMPLATES } from './aws/templates'
import { inTarget } from './shareDesign'
import { generateAws } from './aws/generate'
import { validateAws } from './aws/validate'
import { awsStarterDesign, newAwsService } from './aws/model'

export interface PaletteItem {
  id: string
  label: string
  group: string
  icon: string
  category: Category
  description: string
}

export interface BuilderTarget {
  id: TargetId
  /** switch label */
  label: string
  /** top-bar chip */
  chip: string
  groups: readonly string[]
  palette: PaletteItem[]
  newService: (templateId: string, existing: Service[], x: number, y: number) => Service
  generate: (d: Design) => Generated
  validate: (d: Design, gen: Generated) => Issue[]
  starter: () => Design
  starterLabel: string
  /** fill in generated values (Compose: .env passwords) */
  prepare: (d: Design) => Design
  /** localStorage key of this target's design */
  storeKey: string
  simulateLabel: string
  simulateTitle: string
  downloadTitle: string
  /** Problems tab verdict when there are errors */
  failVerdict: string
  /** under the Files tab */
  filesHint: string
  /** false: the Load tab explains why there is no test for this target */
  loadTest: boolean
}

export const TARGETS: Record<TargetId, BuilderTarget> = {
  compose: {
    id: 'compose',
    label: 'Docker Compose',
    chip: 'Builder · Docker Compose',
    groups: ['Entry', 'Apps', 'Data', 'Messaging', 'Observability'],
    palette: TEMPLATES,
    newService,
    generate,
    validate,
    starter: starterDesign,
    starterLabel: 'Web app starter',
    prepare: ensureSecrets,
    storeKey: 'infralens-builder-v1',
    simulateLabel: 'Simulate up',
    simulateTitle: 'Open in the viewer and animate docker compose up',
    downloadTitle: 'Download compose.yaml, .env, nginx config & Dockerfiles (.zip)',
    failVerdict: 'docker compose up would fail or misbehave',
    filesHint: 'Unzip, then run docker compose up -d in that folder. Folders with a starter Dockerfile need your app\'s source code next to it.',
    loadTest: true,
  },
  aws: {
    id: 'aws',
    label: 'Terraform (AWS)',
    chip: 'Builder · Terraform (AWS)',
    groups: AWS_GROUPS,
    palette: AWS_TEMPLATES,
    newService: newAwsService,
    generate: generateAws,
    validate: validateAws,
    starter: awsStarterDesign,
    starterLabel: 'AWS web app starter',
    prepare: (d) => d,
    storeKey: 'infralens-builder-aws-v1',
    simulateLabel: 'Simulate apply',
    simulateTitle: 'Open in the viewer and animate terraform apply',
    downloadTitle: 'Download the Terraform project (.zip)',
    failVerdict: 'terraform apply would fail or build something broken',
    filesHint: 'Unzip, then run terraform init && terraform plan (or tofu) with your AWS credentials. Nothing here has been applied: review the plan before terraform apply.',
    loadTest: false,
  },
}

export const targetOf = (d: Design): BuilderTarget => TARGETS[d.target ?? 'compose']

/** last target the user worked on */
export const TARGET_STORE = 'infralens-builder-target'

/**
 * A design read back from localStorage, made safe for the current code. Designs saved
 * before targets existed have no `target` and are Compose designs; components that don't
 * belong to the target are dropped (with their links). Returns null when unusable.
 */
export function migrateStored(raw: unknown, target: TargetId): Design | null {
  if (!raw || typeof raw !== 'object') return null
  const d = raw as Partial<Design>
  if (!Array.isArray(d.services) || !Array.isArray(d.links)) return null
  if ((d.target ?? 'compose') !== target) return null
  const services = d.services.filter((s) => s && typeof s === 'object' && typeof s.template === 'string' && inTarget(target, s.template))
  const ids = new Set(services.map((s) => s.id))
  const links = d.links.filter((l) => l && ids.has(l.from) && ids.has(l.to))
  const base: Design = { name: typeof d.name === 'string' ? d.name : 'my-app', services, links, secrets: d.secrets && typeof d.secrets === 'object' ? d.secrets : {} }
  return TARGETS[target].prepare(target === 'aws' ? { target: 'aws', ...base } : base)
}
