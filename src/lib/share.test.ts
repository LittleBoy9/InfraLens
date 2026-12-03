import { describe, expect, it } from 'vitest'
import {
  decodeShare, encodeDesign, encodeProject, fromBase64Url, isSecretProne, isShareHash, linkFor, MAX_JSON_BYTES, SHARE_ERRORS, toBase64Url, type SharedProject,
} from './share'
import { awsSample } from '../samples/aws'
import { MAX_BYTES } from './files'
import { buildProject } from '../core/model/build'

/** deflate-raw + base64url of arbitrary JSON, to forge links */
async function forge(kind: string, value: unknown, version = 1) {
  const bytes = new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value))
  const out = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer())
  return `#v${version}:${kind}=${toBase64Url(out)}`
}

const roundTrip = async (p: SharedProject) => {
  const r = await decodeShare('#' + (await encodeProject(p)))
  if (r?.kind !== 'project') throw new Error(`expected project, got ${JSON.stringify(r)}`)
  return r.project
}

describe('share links', () => {
  it('round-trips a real project with mode and root', async () => {
    const p: SharedProject = { name: 'AWS three-tier', files: awsSample, mode: 'detailed', root: 'envs/prod' }
    const hash = await encodeProject(p)
    expect(hash.startsWith('v1:p=')).toBe(true)
    expect(hash).toMatch(/^v1:p=[A-Za-z0-9_-]+$/)
    expect(await roundTrip(p)).toEqual(p)
    // compression actually helps on source code
    expect(hash.length).toBeLessThan(JSON.stringify(awsSample).length / 2)
  })

  it('keeps unicode, emoji, CRLF, tabs and a BOM-like char exactly', async () => {
    const files = [
      { path: 'ünïcødé/main.tf', content: '# 日本語 — “quotes” 🚀\r\nresource "a" "b" {\r\n\tname = "ß"\r\n}\r\n' },
      { path: 'compose.yaml', content: '﻿services:\n  web:\n    image: nginx\n' },
    ]
    expect((await roundTrip({ name: 'Ωmega', files, mode: 'easy' })).files).toEqual(files)
  })

  it('round-trips files provided for remote Compose includes, which still resolve after decoding', async () => {
    const files = [
      { path: 'compose.yaml', content: 'include:\n  - https://github.com/acme/shared.git#main:db/compose.yaml\nservices:\n  api:\n    image: node\n' },
      { path: '.remote/github.com/acme/shared@main/db/compose.yaml', content: 'services:\n  db:\n    image: postgres\n' },
    ]
    const back = await roundTrip({ name: 'remote', files, mode: 'easy' })
    expect(back.files).toEqual(files)
    const project = buildProject(back.files)
    expect(project.nodes.has('service.db')).toBe(true)
    expect(project.remoteIncludes.map((r) => r.mapped)).toEqual(['.remote/github.com/acme/shared@main/db/compose.yaml'])
  })

  it('round-trips an empty project and omits an unset root', async () => {
    const p = await roundTrip({ name: 'empty', files: [], mode: 'easy' })
    expect(p).toEqual({ name: 'empty', files: [], mode: 'easy' })
    expect('root' in p).toBe(false)
  })

  it('round-trips a builder design as raw JSON', async () => {
    const design = { name: 'my-app', services: [{ id: 'a', name: 'api' }], links: [] }
    const r = await decodeShare('#' + (await encodeDesign(design)))
    expect(r).toEqual({ kind: 'design', design })
  })

  it('ignores hashes that are not share links', async () => {
    expect(await decodeShare('')).toBeNull()
    expect(await decodeShare('#')).toBeNull()
    expect(await decodeShare('#examples')).toBeNull()
    expect(isShareHash('#v1:p=abc')).toBe(true)
    expect(isShareHash('#v12:b=')).toBe(true)
    expect(isShareHash('#vault')).toBe(false)
  })

  it('rejects corrupt or truncated data with a friendly message', async () => {
    const good = await encodeProject({ name: 'x', files: awsSample, mode: 'easy' })
    const bad = ['#v1:p=', '#v1:p=!!!not-base64', '#v1:p=AAAA', '#v1:p', '#v1:p=' + good.slice(5, 60), '#v1:p=a']
    for (const h of bad) expect(await decodeShare(h)).toEqual({ kind: 'error', message: SHARE_ERRORS.corrupt })
    // valid deflate, invalid JSON / invalid UTF-8
    expect(await decodeShare(await forge('p', '{"n":'))).toEqual({ kind: 'error', message: SHARE_ERRORS.corrupt })
  })

  it('rejects other format versions and unknown kinds', async () => {
    expect(await decodeShare(await forge('p', { n: 'x', m: 'easy', f: [] }, 2))).toEqual({ kind: 'error', message: SHARE_ERRORS.version })
    expect(await decodeShare(await forge('z', {}))).toEqual({ kind: 'error', message: SHARE_ERRORS.version })
  })

  it('validates the decoded shape (untrusted input)', async () => {
    const shape = { kind: 'error', message: SHARE_ERRORS.shape }
    expect(await decodeShare(await forge('p', []))).toEqual(shape)
    expect(await decodeShare(await forge('p', { n: 'x', f: 'nope' }))).toEqual(shape)
    expect(await decodeShare(await forge('p', { n: 'x', f: [['a.tf', 42]] }))).toEqual(shape)
    expect(await decodeShare(await forge('p', { n: 'x', f: [['', 'x']] }))).toEqual(shape)
    expect(await decodeShare(await forge('p', { n: 'x', f: [['a.tf', 'x', 'extra']] }))).toEqual(shape)
    expect(await decodeShare(await forge('p', { n: 'x', f: [{ path: 'a.tf', content: 'x' }] }))).toEqual(shape)
    expect(await decodeShare(await forge('b', [1, 2]))).toEqual(shape)
    expect(await decodeShare(await forge('b', 'just a string'))).toEqual({ kind: 'error', message: SHARE_ERRORS.corrupt })
    // odd but harmless fields fall back to defaults
    const r = await decodeShare(await forge('p', { n: 7, m: '<img onerror>', r: 5, f: [['a.tf', 'x']] }))
    expect(r).toEqual({ kind: 'project', project: { name: 'Shared project', mode: 'easy', files: [{ path: 'a.tf', content: 'x' }] } })
  })

  it('enforces the 1 MB per-file rule', async () => {
    const big = 'a'.repeat(MAX_BYTES + 1)
    expect(await decodeShare(await forge('p', { n: 'x', m: 'easy', f: [['a.tf', big]] }))).toEqual({ kind: 'error', message: SHARE_ERRORS.shape })
    // multi-byte chars count as UTF-8 bytes, not characters
    const wide = 'é'.repeat(MAX_BYTES / 2 + 1)
    expect(await decodeShare(await forge('p', { n: 'x', m: 'easy', f: [['a.tf', wide]] }))).toEqual({ kind: 'error', message: SHARE_ERRORS.shape })
  })

  it('stops inflating a decompression bomb', async () => {
    const bomb = await forge('p', { n: 'x', m: 'easy', f: [['a.tf', 'a'.repeat(MAX_JSON_BYTES)]] })
    expect(bomb.length).toBeLessThan(20_000)
    expect(await decodeShare(bomb)).toEqual({ kind: 'error', message: SHARE_ERRORS.large })
  })

  it('base64url and helpers', () => {
    const bytes = new Uint8Array(70_000).map((_, i) => (i * 31) & 255)
    expect(fromBase64Url(toBase64Url(bytes))).toEqual(bytes)
    expect(toBase64Url(new Uint8Array([251, 255]))).toBe('-_8')
    expect(linkFor('v1:p=abc', 'https://x.dev/app/?q=1#old')).toBe('https://x.dev/app/?q=1#v1:p=abc')
    expect(linkFor('v1:b=abc', 'http://localhost:5173/')).toBe('http://localhost:5173/#v1:b=abc')
    expect(isSecretProne('.env')).toBe(true)
    expect(isSecretProne('svc/.env.production')).toBe(true)
    expect(isSecretProne('terraform.tfvars')).toBe(true)
    expect(isSecretProne('prod.auto.tfvars')).toBe(true)
    expect(isSecretProne('main.tf')).toBe(false)
    expect(isSecretProne('my.envrc.yaml')).toBe(false)
  })
})
