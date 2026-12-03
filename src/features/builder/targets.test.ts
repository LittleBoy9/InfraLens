import { describe, expect, it } from 'vitest'
import { starterDesign } from './design'
import { awsStarterDesign } from './aws/model'
import { migrateStored, TARGETS, targetOf } from './targets'

describe('builder targets', () => {
  it('treats designs without a target as Compose', () => {
    expect(targetOf(starterDesign()).id).toBe('compose')
    expect(targetOf(awsStarterDesign()).id).toBe('aws')
    // unchanged key: designs saved before targets existed keep loading
    expect(TARGETS.compose.storeKey).toBe('infralens-builder-v1')
    expect(TARGETS.aws.storeKey).not.toBe(TARGETS.compose.storeKey)
  })

  it('migrates a Compose design saved before targets existed', () => {
    const old = JSON.parse(JSON.stringify(starterDesign()))
    expect('target' in old).toBe(false)
    old.secrets = undefined // very old saves had no secrets map
    const d = migrateStored(old, 'compose')!
    expect(d.target).toBeUndefined()
    expect(d.services).toHaveLength(old.services.length)
    expect(d.links).toHaveLength(old.links.length)
    expect(Object.keys(d.secrets).length).toBeGreaterThan(0) // passwords filled in again
    expect(migrateStored(old, 'aws')).toBeNull()
  })

  it('loads saved AWS designs and drops components that do not belong', () => {
    const aws = JSON.parse(JSON.stringify(awsStarterDesign()))
    expect(migrateStored(aws, 'aws')).toEqual(aws)
    const stray = { ...starterDesign().services[0], id: 'zzz' }
    const mixed = { ...aws, services: [...aws.services, stray], links: [...aws.links, { id: 'l', from: 'zzz', to: aws.services[0].id, waitHealthy: false, calls: 1 }] }
    const d = migrateStored(mixed, 'aws')!
    expect(d.services).toHaveLength(aws.services.length)
    expect(d.links).toHaveLength(aws.links.length)
    expect(migrateStored(aws, 'compose')).toBeNull()
    expect(migrateStored('nope', 'aws')).toBeNull()
    expect(migrateStored({ services: 'x', links: [] }, 'compose')).toBeNull()
  })
})
