import { describe, expect, it } from 'vitest'
import { generate, starterDesign } from './design'
import { designForShare, designFromShare } from './shareDesign'
import { decodeShare, encodeDesign } from '../../lib/share'
import { awsStarterDesign } from './aws/model'
import { generateAws } from './aws/generate'

describe('builder share links', () => {
  it('round-trips the starter design through a link, with fresh secrets', async () => {
    const d = starterDesign()
    d.services[0].env.push({ key: 'GREETING', value: 'héllo 👋\r\nline2' })
    const hash = await encodeDesign(designForShare(d))
    expect(Object.values(d.secrets).some((s) => hash.includes(s))).toBe(false)
    const r = await decodeShare('#' + hash)
    if (r?.kind !== 'design') throw new Error('expected a design')
    const back = designFromShare(r.design)
    expect(back).not.toBeNull()
    expect({ ...back, secrets: {} }).toEqual({ ...d, secrets: {} })
    // the recipient gets a full set of new passwords, not the sender's
    expect(Object.keys(back!.secrets).sort()).toEqual(Object.keys(d.secrets).sort())
    expect(Object.values(back!.secrets)).not.toEqual(Object.values(d.secrets))
    expect(generate(back!).files.map((f) => f.path)).toEqual(generate(d).files.map((f) => f.path))
  })

  it('accepts an empty design', () => {
    expect(designFromShare({ name: 'x', services: [], links: [], secrets: {} })).toEqual({ name: 'x', services: [], links: [], secrets: {} })
  })

  it('rejects malformed designs', () => {
    const good = designForShare(starterDesign())
    const svc = good.services[0]
    const bad: unknown[] = [
      null,
      [],
      { ...good, services: 'x' },
      { ...good, name: 5 },
      { ...good, services: [{ ...svc, template: 'evil' }] },
      { ...good, services: [{ ...svc, replicas: '2' }] },
      { ...good, services: [{ ...svc, x: Infinity }] },
      { ...good, services: [{ ...svc, env: [{ key: 'A', value: 1 }] }] },
      { ...good, services: [{ ...svc, hostPort: '80' }] },
      { ...good, services: [svc, svc] },
      { ...good, links: [{ ...good.links[0], to: 'missing' }] },
      { ...good, links: [{ ...good.links[0], calls: null }] },
    ]
    for (const b of bad) expect(designFromShare(JSON.parse(JSON.stringify(b ?? null)))).toBeNull()
  })

  it('drops unknown fields', () => {
    const good = designForShare(starterDesign())
    const raw = JSON.parse(JSON.stringify({ ...good, __proto__x: 1, services: good.services.map((s) => ({ ...s, extra: '<script>' })) }))
    const d = designFromShare(raw)!
    expect('__proto__x' in d).toBe(false)
    expect(d.services.every((s) => !('extra' in s))).toBe(true)
  })
})

describe('builder share links: targets', () => {
  it('reads links made before targets as Compose designs', () => {
    const old = JSON.parse(JSON.stringify(designForShare(starterDesign())))
    expect('target' in old).toBe(false)
    const d = designFromShare(old)!
    expect(d.target).toBeUndefined()
    expect(d.services.map((s) => s.name)).toEqual(starterDesign().services.map((s) => s.name))
    expect(designFromShare({ ...old, target: 'compose' })?.target).toBeUndefined()
  })

  it('round-trips a Terraform (AWS) design with its settings', async () => {
    const d = awsStarterDesign()
    d.services.find((s) => s.name === 'db')!.props!.multiAz = true
    const r = await decodeShare('#' + (await encodeDesign(designForShare(d))))
    if (r?.kind !== 'design') throw new Error('expected a design')
    const back = designFromShare(r.design)!
    expect(back).toEqual(d)
    expect(generateAws(back).files).toEqual(generateAws(d).files)
  })

  it('rejects mixed or malformed Terraform designs', () => {
    const aws = JSON.parse(JSON.stringify(designForShare(awsStarterDesign())))
    const compose = JSON.parse(JSON.stringify(designForShare(starterDesign())))
    const bad: unknown[] = [
      { ...aws, target: 'pulumi' },
      { ...aws, target: undefined }, // AWS components in a Compose design
      { ...compose, target: 'aws' }, // Compose components in an AWS design
      { ...aws, services: [{ ...aws.services[0], props: 'x' }] },
      { ...aws, services: [{ ...aws.services[0], props: { cidr: { nested: true } } }] },
      { ...aws, services: [{ ...aws.services[0], props: { 'bad key': 1 } }] },
      { ...aws, services: [{ ...aws.services[0], props: { n: 'x'.repeat(5000) } }] },
    ]
    for (const b of bad) expect(designFromShare(JSON.parse(JSON.stringify(b)))).toBeNull()
  })
})
