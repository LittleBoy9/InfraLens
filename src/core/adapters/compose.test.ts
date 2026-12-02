/** Compose multi-file features: include: and extends: */
import { describe, expect, it } from 'vitest'
import { buildProject, type SourceFile } from '../model/build'
import { mergeService, rebaseService, relPath } from './composeMerge'

const build = (files: Record<string, string>) => buildProject(Object.entries(files).map(([path, content]): SourceFile => ({ path, content })))
const deps = (p: ReturnType<typeof buildProject>, id: string) => p.nodes.get(id)?.deps.map((d) => d.target) ?? []
const ids = (p: ReturnType<typeof buildProject>) => [...p.nodes.keys()].sort()
const attr = (p: ReturnType<typeof buildProject>, id: string, name: string) => p.nodes.get(id)?.attributes.find((a) => a.name === name)

describe('Compose include:', () => {
  it('short form: included services join the project, no duplicate project for the included file', () => {
    const p = build({
      'compose.yaml': 'include:\n  - db/compose.yaml\nservices:\n  api:\n    image: node\n    depends_on: [db]\n',
      'db/compose.yaml': 'services:\n  db:\n    image: postgres\n    volumes:\n      - pgdata:/var/lib/postgresql/data\nvolumes:\n  pgdata: {}\n',
    })
    expect(p.errors).toEqual([])
    expect(p.unresolved).toEqual([])
    // one project: no `db/` prefixed copies
    expect(ids(p)).toEqual(['network.default', 'service.api', 'service.db', 'volume.pgdata'])
    expect(deps(p, 'service.api')).toContain('service.db')
    expect(deps(p, 'service.db')).toContain('volume.pgdata')
    // nodes point at the file that defines them
    expect(p.nodes.get('service.db')?.file).toBe('db/compose.yaml')
    expect(p.nodes.get('service.db')?.line).toBe(2)
    expect(p.nodes.get('service.api')?.file).toBe('compose.yaml')
  })

  it('a compose file with only include: is still the project root', () => {
    const p = build({
      'compose.yaml': 'include:\n  - ./web.yaml\n',
      'web.yaml': 'services:\n  web:\n    image: nginx\n',
    })
    expect(p.errors).toEqual([])
    expect(p.nodes.has('service.web')).toBe(true)
    expect(p.langOf('web.yaml')).toBe('yaml')
  })

  it('long form: path list merges as overrides, project_directory and env_file are honoured', () => {
    const p = build({
      'stack/compose.yaml': 'include:\n  - path:\n      - ../third/compose.yaml\n      - ../third/override.yaml\n    project_directory: ../third\n    env_file: ../third/prod.env\nservices:\n  app:\n    image: app\n',
      'third/compose.yaml': 'services:\n  cache:\n    image: redis:${REDIS_TAG}\n    build: ./cache\n',
      'third/override.yaml': 'services:\n  cache:\n    ports: ["6379:6379"]\n',
      'third/prod.env': 'REDIS_TAG=7\n',
      'third/cache/Dockerfile': 'FROM redis\n',
    })
    expect(p.errors).toEqual([])
    expect(ids(p)).toEqual(expect.arrayContaining(['service.app', 'service.cache', 'env.REDIS_TAG', 'host']))
    // override merged in (no conflict error), its ports published
    expect(deps(p, 'service.cache')).toContain('host')
    expect(p.nodes.get('env.REDIS_TAG')?.value).toBe('7')
    // build context resolved against the include's project directory
    expect(deps(p, 'service.cache')).toContain('third/cache/Dockerfile#image')
  })

  it('a missing env_file is reported', () => {
    const p = build({
      'compose.yaml': 'include:\n  - path: a.yaml\n    env_file: nope.env\n',
      'a.yaml': 'services:\n  a:\n    image: x\n',
    })
    expect(p.unresolved.map((u) => u.ref)).toContain('env_file nope.env: file not in the upload')
  })

  it('resolves relative paths from the including file in a subdirectory, and nested includes', () => {
    const p = build({
      'app/compose.yaml': 'include:\n  - ../shared/infra.yaml\nservices:\n  web:\n    image: nginx\n    networks: [backend]\n',
      'shared/infra.yaml': 'include:\n  - ./db/db.yaml\nnetworks:\n  backend: {}\n',
      'shared/db/db.yaml': 'services:\n  db:\n    image: postgres\n',
    })
    expect(p.errors).toEqual([])
    expect(p.unresolved).toEqual([])
    expect(ids(p)).toEqual(['network.backend', 'network.default', 'service.db', 'service.web'])
    expect(deps(p, 'service.web')).toContain('network.backend')
    expect(p.nodes.get('service.db')?.file).toBe('shared/db/db.yaml')
  })

  it('like Compose, an included file must declare the networks it uses', () => {
    const p = build({
      'compose.yaml': 'include:\n  - db.yaml\nnetworks:\n  backend: {}\n',
      'db.yaml': 'services:\n  db:\n    image: postgres\n    networks: [backend]\n',
    })
    expect(p.unresolved).toEqual([{ from: 'service.db', ref: 'network "backend"' }])
  })

  it('detects include cycles without looping, and still shows the files', () => {
    const p = build({
      'compose.yaml': 'include:\n  - b.yaml\nservices:\n  a:\n    image: x\n',
      'b.yaml': 'include:\n  - compose.yaml\nservices:\n  b:\n    image: y\n',
    })
    expect(p.errors.some((e) => /include cycle: compose\.yaml → b\.yaml → compose\.yaml/.test(e.message))).toBe(true)
    expect(ids(p)).toEqual(expect.arrayContaining(['service.a', 'service.b']))
    // a cycle with no outside root (nobody is the project file) still renders
    const q = build({ 'x/compose.yaml': 'include:\n  - ../y/compose.yaml\nservices:\n  x:\n    image: x\n', 'y/compose.yaml': 'include:\n  - ../x/compose.yaml\nservices:\n  y:\n    image: y\n' })
    expect(q.errors.some((e) => /include cycle/.test(e.message))).toBe(true)
    expect([...q.nodes.values()].filter((n) => n.type !== 'network').map((n) => n.name).sort()).toEqual(['x', 'y'])
  })

  it('a missing include is a clear "not in the upload" warning', () => {
    const p = build({ 'compose.yaml': 'include:\n  - ./missing/compose.yaml\n  - https://github.com/x/y.git\nservices:\n  a:\n    image: x\n' })
    expect(p.unresolved).toEqual([
      { from: 'compose.yaml', ref: 'include missing/compose.yaml: file not in the upload' },
      { from: 'compose.yaml', ref: 'include https://github.com/x/y.git: remote includes are not fetched' },
    ])
    expect(p.nodes.has('service.a')).toBe(true)
  })

  it('reports conflicts between a file and what it includes, keeps the included definition', () => {
    const p = build({
      'compose.yaml': 'include:\n  - db.yaml\nservices:\n  db:\n    image: mysql\nnetworks:\n  shared:\n    external: true\n',
      'db.yaml': 'services:\n  db:\n    image: postgres\nnetworks:\n  shared:\n    external: true\n',
    })
    expect(p.errors).toHaveLength(1)
    expect(p.errors[0]).toMatchObject({ file: 'compose.yaml', line: 4 })
    expect(p.errors[0].message).toMatch(/services\.db conflicts with the one defined in db\.yaml/)
    expect(p.nodes.get('service.db')?.type).toBe('postgres')
    // identical definitions (the same external network declared twice) are not a conflict
    expect(p.nodes.has('network.shared')).toBe(true)
  })

  it('the same file included twice (diamond) is not a conflict', () => {
    const p = build({
      'compose.yaml': 'include:\n  - a.yaml\n  - b.yaml\n',
      'a.yaml': 'include:\n  - common.yaml\nservices:\n  a:\n    image: a\n',
      'b.yaml': 'include:\n  - common.yaml\nservices:\n  b:\n    image: b\n',
      'common.yaml': 'services:\n  redis:\n    image: redis\n',
    })
    expect(p.errors).toEqual([])
    expect(ids(p)).toEqual(['network.default', 'service.a', 'service.b', 'service.redis'])
  })

  it('docker-compose.override.yml still merges onto included services', () => {
    const p = build({
      'docker-compose.yml': 'include:\n  - db.yaml\n',
      'docker-compose.override.yml': 'services:\n  db:\n    ports: ["5432:5432"]\n',
      'db.yaml': 'services:\n  db:\n    image: postgres\n',
    })
    expect(p.errors).toEqual([])
    expect(deps(p, 'service.db')).toContain('host')
  })
})

describe('Compose extends:', () => {
  it('same file, short and long form: map-merge, append-unique, override', () => {
    const p = build({
      'compose.yaml': [
        'services:',
        '  base:',
        '    image: app:1',
        '    environment:',
        '      LOG: info',
        '      MODE: base',
        '    ports: ["80:80"]',
        '    command: base',
        '  web:',
        '    extends: base',
        '    environment:',
        '      - MODE=web',
        '    ports: ["80:80", "443:443"]',
        '    command: web',
        '  worker:',
        '    extends:',
        '      service: base',
        '    image: app:2',
        '',
      ].join('\n'),
    })
    expect(p.errors).toEqual([])
    const web = p.nodes.get('service.web')!
    expect(attr(p, 'service.web', 'environment')?.expr).toBe('{"LOG":"info","MODE":"web"}')
    expect(attr(p, 'service.web', 'ports')?.expr).toBe('["80:80","443:443"]')
    expect(attr(p, 'service.web', 'command')?.expr).toBe('"web"')
    expect(web.type).toBe('app:1')
    expect(web.notes?.[0]).toMatch(/^Inherits image, environment, ports, command from extends compose\.yaml#base/)
    // inherited settings point at the extends: line, own settings at their own line
    expect(attr(p, 'service.web', 'image')?.line).toBe(10)
    expect(attr(p, 'service.web', 'command')?.line).toBe(14)
    expect(web.line).toBe(9)
    expect(p.nodes.get('service.worker')?.type).toBe('app:2')
    // extends is not a start-order dependency
    expect(deps(p, 'service.web')).not.toContain('service.base')
  })

  it('from another file: the base file is not its own project, relative paths are rebased', () => {
    const p = build({
      'app/compose.yaml': 'services:\n  api:\n    extends:\n      file: ../common/base.yml\n      service: node\n    depends_on: [db]\n  db:\n    image: postgres\n',
      'common/base.yml': 'services:\n  node:\n    build: ./api\n    depends_on:\n      cache:\n        condition: service_healthy\n    volumes:\n      - ./src:/app\n  cache:\n    image: redis\n',
      'common/api/Dockerfile': 'FROM node\n',
    })
    expect(p.errors).toEqual([])
    expect(p.unresolved).toEqual([])
    expect(ids(p).filter((i) => i.startsWith('service.'))).toEqual(['service.api', 'service.db'])
    const api = p.nodes.get('service.api')!
    expect(api.file).toBe('app/compose.yaml')
    expect(api.notes?.[0]).toMatch(/extends common\/base\.yml#node/)
    expect(deps(p, 'service.api')).toContain('common/api/Dockerfile#image')
    expect(deps(p, 'service.api')).toContain('service.db')
    expect(attr(p, 'service.api', 'depends_on')?.expr).toBe('{"cache":{"condition":"service_healthy"},"db":null}')
    expect(attr(p, 'service.api', 'volumes')?.expr).toBe('["../common/src:/app"]')
  })

  it('follows chains across files', () => {
    const p = build({
      'compose.yaml': 'services:\n  web:\n    extends:\n      file: mid.yml\n      service: mid\n    labels: [tier=web]\n',
      'mid.yml': 'services:\n  mid:\n    extends:\n      file: root.yml\n      service: root\n    labels:\n      team: core\n',
      'root.yml': 'services:\n  root:\n    image: nginx\n    labels:\n      tier: base\n',
    })
    expect(p.errors).toEqual([])
    expect(p.unresolved).toEqual([])
    expect(p.nodes.get('service.web')?.type).toBe('nginx')
    expect(attr(p, 'service.web', 'labels')?.expr).toBe('{"tier":"web","team":"core"}')
    expect(p.nodes.get('service.web')?.notes?.[0]).toMatch(/extends mid\.yml#mid, which extends root\.yml#root/)
    expect(ids(p)).toEqual(['network.default', 'service.web'])
  })

  it('reports cycles without looping', () => {
    const p = build({ 'compose.yaml': 'services:\n  a:\n    extends: b\n  b:\n    extends: a\n    image: x\n' })
    expect(p.errors.some((e) => e.message === 'extends cycle: compose.yaml#a → compose.yaml#b → compose.yaml#a')).toBe(true)
    expect(p.nodes.has('service.a')).toBe(true)
    expect(p.nodes.has('service.b')).toBe(true)
  })

  it('missing base file / service are unresolved warnings', () => {
    const p = build({ 'compose.yaml': 'services:\n  a:\n    extends:\n      file: gone.yml\n      service: x\n  b:\n    extends: nope\n' })
    expect(p.unresolved).toEqual([
      { from: 'service.a', ref: 'extends gone.yml#x: file not in the upload' },
      { from: 'service.b', ref: 'extends compose.yaml#nope: no service "nope" in compose.yaml' },
    ])
  })
})

describe('composeMerge helpers', () => {
  it('relPath', () => {
    expect(relPath('app', 'common/api')).toBe('../common/api')
    expect(relPath('a/b', 'a/b')).toBe('.')
    expect(relPath('', 'x/y')).toBe('x/y')
  })
  it('rebaseService leaves named volumes, URLs and absolute paths alone', () => {
    const s = rebaseService({ build: { context: 'https://git/x' }, volumes: ['data:/d', '/abs:/a', './rel:/r'], env_file: ['.env'] }, 'b', 'a')
    expect(s).toEqual({ build: { context: 'https://git/x' }, volumes: ['data:/d', '/abs:/a', '../b/rel:/r'], env_file: ['../b/.env'] })
  })
  it('mergeService: volumes by target, build maps, nulls keep the base', () => {
    expect(mergeService({ volumes: ['a:/x', 'b:/y'], build: '.', command: 'x', extends: 'z' }, { volumes: ['c:/x'], build: { target: 'prod' }, command: null })).toEqual({
      volumes: ['c:/x', 'b:/y'],
      build: { context: '.', target: 'prod' },
      command: 'x',
    })
  })
})
