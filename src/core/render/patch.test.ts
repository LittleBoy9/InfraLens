import { describe, expect, it } from 'vitest'
import { DELETED, jsonPatch, strategicMerge } from './patch'

describe('strategic merge patch', () => {
  it('merges maps recursively and removes keys set to null', () => {
    expect(strategicMerge({ a: 1, b: { c: 2, d: 3 } }, { b: { c: 9, d: null }, e: 5 })).toEqual({ a: 1, b: { c: 9 }, e: 5 })
  })

  it('merges containers, env and ports by their keys; other lists are replaced', () => {
    const base = {
      containers: [
        { name: 'app', image: 'a:1', env: [{ name: 'A', value: '1' }, { name: 'B', value: '2' }], ports: [{ containerPort: 80 }], args: ['x', 'y'] },
        { name: 'side', image: 's:1' },
      ],
    }
    const out = strategicMerge(base, {
      containers: [{ name: 'app', env: [{ name: 'B', value: 'two' }, { name: 'C', value: '3' }], ports: [{ containerPort: 80, name: 'http' }], args: ['z'] }],
    })
    expect(out).toEqual({
      containers: [
        { name: 'app', image: 'a:1', env: [{ name: 'A', value: '1' }, { name: 'B', value: 'two' }, { name: 'C', value: '3' }], ports: [{ containerPort: 80, name: 'http' }], args: ['z'] },
        { name: 'side', image: 's:1' },
      ],
    })
  })

  it('merges Service ports by port, volumes by name, volumeMounts by mountPath', () => {
    expect(strategicMerge({ ports: [{ port: 80, targetPort: 8080 }] }, { ports: [{ port: 80, targetPort: 9090 }, { port: 443 }] })).toEqual({
      ports: [{ port: 80, targetPort: 9090 }, { port: 443 }],
    })
    expect(strategicMerge({ volumeMounts: [{ mountPath: '/a', name: 'x' }] }, { volumeMounts: [{ mountPath: '/a', readOnly: true }] })).toEqual({
      volumeMounts: [{ mountPath: '/a', name: 'x', readOnly: true }],
    })
  })

  it('supports $patch: delete for list items, maps and the whole object', () => {
    expect(strategicMerge({ containers: [{ name: 'a' }, { name: 'b' }] }, { containers: [{ name: 'a', $patch: 'delete' }] })).toEqual({ containers: [{ name: 'b' }] })
    expect(strategicMerge({ spec: { x: 1 }, keep: 1 }, { spec: { $patch: 'delete' } })).toEqual({ keep: 1 })
    expect(strategicMerge({ kind: 'X' }, { kind: 'X', $patch: 'delete' })).toBe(DELETED)
  })

  it('supports $patch: replace on maps and lists', () => {
    expect(strategicMerge({ spec: { a: 1, b: 2 } }, { spec: { $patch: 'replace', c: 3 } })).toEqual({ spec: { c: 3 } })
    expect(strategicMerge({ containers: [{ name: 'a' }] }, { containers: [{ $patch: 'replace' }, { name: 'b' }] })).toEqual({ containers: [{ name: 'b' }] })
  })
})

describe('JSON patch (RFC 6902)', () => {
  const doc = { spec: { replicas: 1, list: ['a', 'b'], 'a/b': 1, 'c~d': 2 } }

  it('add / remove / replace, with escaped pointers and "-"', () => {
    expect(
      jsonPatch(doc, [
        { op: 'add', path: '/spec/list/-', value: 'c' },
        { op: 'add', path: '/spec/list/0', value: 'z' },
        { op: 'replace', path: '/spec/replicas', value: 3 },
        { op: 'remove', path: '/spec/a~1b' },
        { op: 'replace', path: '/spec/c~0d', value: 4 },
      ]),
    ).toEqual({ spec: { replicas: 3, list: ['z', 'a', 'b', 'c'], 'c~d': 4 } })
    // the input is not mutated
    expect(doc.spec.replicas).toBe(1)
  })

  it('copy / move / test', () => {
    expect(
      jsonPatch(doc, [
        { op: 'test', path: '/spec/replicas', value: 1 },
        { op: 'copy', from: '/spec/replicas', path: '/spec/min' },
        { op: 'move', from: '/spec/list', path: '/items' },
      ]),
    ).toEqual({ spec: { replicas: 1, min: 1, 'a/b': 1, 'c~d': 2 }, items: ['a', 'b'] })
  })

  it('throws readable errors', () => {
    expect(() => jsonPatch(doc, [{ op: 'test', path: '/spec/replicas', value: 2 }])).toThrow(/operation 1 \(test \/spec\/replicas\): test failed/)
    expect(() => jsonPatch(doc, [{ op: 'replace', path: '/spec/nope', value: 2 }])).toThrow(/does not exist/)
    expect(() => jsonPatch(doc, [{ op: 'remove', path: '/spec/list/5' }])).toThrow(/out of range/)
    expect(() => jsonPatch(doc, [{ op: 'frobnicate', path: '/x' }])).toThrow(/unknown op/)
    expect(() => jsonPatch(doc, { op: 'add' })).toThrow(/list of operations/)
    expect(() => jsonPatch(doc, [{ op: 'add', path: 'no-slash', value: 1 }])).toThrow(/must start with/)
  })
})
