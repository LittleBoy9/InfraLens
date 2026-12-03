/** Remote Compose sources: classification, auto-mapping and placing provided files */
import { describe, expect, it } from 'vitest'
import { expectedPath, findProvided, isRemoteRef, parseRemoteRef, placeProvided, type RemoteRef } from './composeRemote'

const ref = (raw: string): RemoteRef => {
  const r = parseRemoteRef(raw)
  if (!r) throw new Error(`not remote: ${raw}`)
  return r
}
const pick = (r: RemoteRef) => ({ kind: r.kind, host: r.host, repo: r.repo, ref: r.ref, path: r.path, isDir: r.isDir, root: r.root })

describe('parseRemoteRef', () => {
  it('local paths are not remote', () => {
    for (const p of ['db/compose.yaml', './x.yml', '../shared/infra.yaml', '/abs/compose.yaml', 'github.com/org/repo']) {
      expect(isRemoteRef(p)).toBe(false)
      expect(parseRemoteRef(p)).toBeUndefined()
    }
  })

  it('git over https with #ref:path', () => {
    const r = ref('https://github.com/org/repo.git#v1.2.0:deploy/compose.yaml')
    expect(pick(r)).toEqual({ kind: 'git', host: 'github.com', repo: 'org/repo', ref: 'v1.2.0', path: 'deploy/compose.yaml', isDir: false, root: '.remote/github.com/org/repo@v1.2.0' })
    expect(r.label).toBe('github.com/org/repo @ v1.2.0 → deploy/compose.yaml')
    expect(r.name).toBe('org/repo @ v1.2.0')
    expect(expectedPath(r)).toBe('.remote/github.com/org/repo@v1.2.0/deploy/compose.yaml')
  })

  it('git scp form, ssh:// with a port, no fragment, ref only, folder path', () => {
    expect(pick(ref('git@github.com:org/repo.git#main:stacks/db'))).toMatchObject({ kind: 'git', host: 'github.com', repo: 'org/repo', ref: 'main', path: 'stacks/db', isDir: true })
    expect(pick(ref('ssh://git@git.example.com:2222/team/infra.git'))).toMatchObject({ kind: 'git', host: 'git.example.com:2222', repo: 'team/infra', ref: undefined, path: '', isDir: true, root: '.remote/git.example.com_2222/team/infra@HEAD' })
    expect(pick(ref('https://gitlab.com/group/app#release/2.0'))).toMatchObject({ kind: 'git', repo: 'group/app', ref: 'release/2.0', path: '', root: '.remote/gitlab.com/group/app@release_2.0' })
    // a known git host with owner/repo is a repository even without .git
    expect(ref('https://github.com/org/repo').kind).toBe('git')
    // query form (newer BuildKit)
    expect(pick(ref('https://github.com/org/repo.git?ref=v2&subdir=compose'))).toMatchObject({ ref: 'v2', path: 'compose', isDir: true })
  })

  it('OCI artifacts: tag, digest, default latest', () => {
    expect(pick(ref('oci://docker.io/acme/stack:1.4'))).toMatchObject({ kind: 'oci', host: 'docker.io', repo: 'acme/stack', ref: '1.4', isDir: true, root: '.remote/docker.io/acme/stack@1.4' })
    expect(ref('oci://docker.io/acme/stack:1.4').label).toBe('docker.io/acme/stack:1.4')
    expect(ref('oci://docker.io/acme/stack:1.4').name).toBe('acme/stack:1.4')
    const d = ref('oci://ghcr.io/acme/stack@sha256:abc123')
    expect(pick(d)).toMatchObject({ host: 'ghcr.io', repo: 'acme/stack', ref: 'sha256:abc123', root: '.remote/ghcr.io/acme/stack@sha256_abc123' })
    expect(d.label).toBe('ghcr.io/acme/stack@sha256:abc123')
    expect(pick(ref('oci://registry.local:5000/stack'))).toMatchObject({ host: 'registry.local:5000', repo: 'stack', ref: undefined, root: '.remote/registry.local_5000/stack@latest' })
    expect(expectedPath(ref('oci://docker.io/acme/stack:1.4'))).toBe('.remote/docker.io/acme/stack@1.4/compose.yaml')
  })

  it('plain URLs and unknown schemes', () => {
    const h = ref('https://example.com/stacks/monitoring/compose.yaml')
    expect(pick(h)).toEqual({ kind: 'http', host: 'example.com', repo: 'stacks/monitoring', ref: undefined, path: 'compose.yaml', isDir: false, root: '.remote/example.com/stacks/monitoring' })
    expect(h.label).toBe('example.com/stacks/monitoring/compose.yaml')
    expect(h.name).toBe('monitoring/compose.yaml')
    expect(ref('https://raw.githubusercontent.com/org/repo/main/compose.yml').kind).toBe('http')
    expect(pick(ref('s3://bucket/stack/compose.yaml'))).toMatchObject({ kind: 'other', host: 's3/bucket', repo: 'stack', path: 'compose.yaml' })
  })

  it('never lets a reference escape the virtual folder', () => {
    const r = ref('https://github.com/../../etc.git#main:../../../passwd.yaml')
    expect(expectedPath(r).startsWith('.remote/')).toBe(true)
    expect(expectedPath(r).split('/')).not.toContain('..')
  })
})

describe('findProvided', () => {
  const r = ref('https://github.com/org/shared.git#v1.2.0:db/compose.yaml')

  it('a provided file under the virtual folder wins', () => {
    expect(findProvided(r, ['shared/db/compose.yaml', '.remote/github.com/org/shared@v1.2.0/db/compose.yaml'])).toBe('.remote/github.com/org/shared@v1.2.0/db/compose.yaml')
  })

  it('auto-maps a folder named after the repository (repo, repo-ref, repo-ref without v, repo@ref)', () => {
    for (const folder of ['shared', 'Shared', 'shared-v1.2.0', 'shared-1.2.0', 'shared@v1.2.0'])
      expect(findProvided(r, ['compose.yaml', `vendor/${folder}/db/compose.yaml`])).toBe(`vendor/${folder}/db/compose.yaml`)
    // the shortest match wins; a folder with another name or another ref does not match
    expect(findProvided(r, ['a/b/shared/db/compose.yaml', 'x/shared/db/compose.yaml'])).toBe('x/shared/db/compose.yaml')
    expect(findProvided(r, ['other/db/compose.yaml', 'shared-v2/db/compose.yaml', 'db/compose.yaml'])).toBeUndefined()
  })

  it('a folder reference finds compose.yaml / docker-compose.yml in that folder', () => {
    const dir = ref('git@github.com:org/stack.git')
    expect(findProvided(dir, ['stack/docker-compose.yml'])).toBe('stack/docker-compose.yml')
    expect(findProvided(dir, ['stack/docker-compose.yml', 'stack/compose.yaml'])).toBe('stack/compose.yaml')
    expect(findProvided(ref('https://example.com/stacks/monitoring/compose.yaml'), ['monitoring/compose.yaml'])).toBe('monitoring/compose.yaml')
  })
})

describe('placeProvided', () => {
  const r = ref('https://github.com/org/shared.git#main:db/compose.yaml')
  const f = (path: string, content = 'x') => ({ path, content })

  it('a single file goes to the expected path, whatever it is called', () => {
    expect(placeProvided(r, [f('my-db.yml', 'services: {}')])).toEqual({ ok: true, target: '.remote/github.com/org/shared@main/db/compose.yaml', files: [f('.remote/github.com/org/shared@main/db/compose.yaml', 'services: {}')] })
  })

  it('a repository folder keeps its layout around the matching file', () => {
    const out = placeProvided(r, [f('db/compose.yaml'), f('db/.env'), f('db/api/Dockerfile'), f('README.yaml'), f('web/compose.yaml')])
    expect(out.ok && out.target).toBe('.remote/github.com/org/shared@main/db/compose.yaml')
    expect(out.ok && out.files.map((x) => x.path)).toEqual([
      '.remote/github.com/org/shared@main/db/compose.yaml',
      '.remote/github.com/org/shared@main/db/.env',
      '.remote/github.com/org/shared@main/db/api/Dockerfile',
      '.remote/github.com/org/shared@main/README.yaml',
      '.remote/github.com/org/shared@main/web/compose.yaml',
    ])
    // the picked folder is the target's own folder: placed under db/
    const sub = placeProvided(r, [f('compose.yaml'), f('.env')])
    expect(sub.ok && sub.files.map((x) => x.path)).toEqual(['.remote/github.com/org/shared@main/db/compose.yaml', '.remote/github.com/org/shared@main/db/.env'])
  })

  it('explains when nothing matches', () => {
    const out = placeProvided(r, [f('a.yaml'), f('b.yaml')])
    expect(out.ok).toBe(false)
    expect(!out.ok && out.error).toMatch(/None of these files is compose\.yaml/)
    expect(placeProvided(r, []).ok).toBe(false)
  })
})
