import { describe, expect, it } from 'vitest'
import { generate, starterDesign } from './design'
import { designForShare, designFromShare } from './shareDesign'
import { decodeShare, encodeDesign } from '../../lib/share'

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
