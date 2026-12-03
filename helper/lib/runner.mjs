/**
 * One load-test run: write files → docker compose build/up --wait → k6 (grafana/k6 image on the
 * project network) + docker stats → per-second points → always tear down (down -v, built images,
 * temp dir). `dryRun` replaces every Docker step with synthetic data (for trying the UI without
 * Docker, and for tests).
 */
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { checkComposeConfig, noPortsOverride, publishingServices } from './compose.mjs'
import { COMPOSE_NAMES, DIR_MODE, fileMode, withPlaceholders } from './files.mjs'
import { createAggregator, parseStats } from './metrics.mjs'
import { k6Script, peakRate, targetRateAt } from './plan.mjs'

export const K6_IMAGE = 'grafana/k6:1.4.2'
export const TERMINAL = new Set(['done', 'error', 'cancelled'])

const MAX_HISTORY_POINTS = 700
const MAX_HISTORY_LOGS = 200
const TAIL_LINES = 40

class Cancelled extends Error {}
class StepError extends Error {
  constructor(message, tail) {
    super(message)
    this.tail = tail
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export class Run {
  constructor({ id, files, plan, placeholders, dryRun = false, log = () => {} }) {
    this.id = id
    this.project = `infralens-${id}`
    this.plan = plan
    this.dryRun = dryRun
    this.log = log
    const withStubs = withPlaceholders(files, placeholders)
    this.files = withStubs.files
    this.placeholders = withStubs.added
    this.phase = 'queued'
    this.history = []
    this.listeners = new Set()
    this.children = new Set()
    this.cancelled = false
    this.dir = null
    this.composeArgs = null
    this.tail = []
    this.finished = null
  }

  // ---------- events
  emit(type, data) {
    const ev = { type, data }
    if (type === 'phase') this.phase = data.phase
    this.history.push(ev)
    // keep history bounded: old log lines go first, then old points
    if (this.history.length > MAX_HISTORY_POINTS + MAX_HISTORY_LOGS) {
      const i = this.history.findIndex((e) => e.type === 'log')
      this.history.splice(i >= 0 ? i : this.history.findIndex((e) => e.type === 'point'), 1)
    }
    for (const fn of this.listeners) fn(ev)
  }
  setPhase(phase, message, extra = {}) {
    this.log(`run ${this.id}: ${phase}${message ? ` · ${message}` : ''}`)
    this.emit('phase', { phase, message, ...extra })
  }
  subscribe(fn) {
    for (const ev of this.history) fn(ev)
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
  get done() {
    return TERMINAL.has(this.phase)
  }

  // ---------- process helpers
  check() {
    if (this.cancelled) throw new Cancelled('cancelled')
  }
  /** run a command; resolves { code, out } and streams lines to onLine; keeps a tail for errors */
  exec(cmd, args, { onLine, onStdout, input, quiet = false, timeoutMs } = {}) {
    return new Promise((resolve) => {
      const child = spawn(cmd, args, { cwd: this.dir ?? undefined, stdio: ['pipe', 'pipe', 'pipe'] })
      this.children.add(child)
      let out = ''
      const timer = timeoutMs ? setTimeout(() => child.kill('SIGTERM'), timeoutMs) : null
      const lines = (stream, sink) => {
        let buf = ''
        stream.setEncoding('utf8')
        stream.on('data', (d) => {
          buf += d
          let i
          while ((i = buf.indexOf('\n')) >= 0) {
            sink(buf.slice(0, i))
            buf = buf.slice(i + 1)
          }
        })
        stream.on('end', () => buf && sink(buf))
      }
      const keep = (line) => {
        const l = line.replace(/\r/g, '').trimEnd()
        if (!l) return
        if (!quiet) {
          this.tail.push(l)
          if (this.tail.length > TAIL_LINES) this.tail.shift()
        }
        onLine?.(l)
      }
      lines(child.stdout, (l) => {
        if (onStdout) onStdout(l)
        else {
          out += l + '\n'
          keep(l)
        }
      })
      lines(child.stderr, keep)
      child.on('error', (e) => {
        keep(String(e.message))
      })
      child.on('close', (code) => {
        if (timer) clearTimeout(timer)
        this.children.delete(child)
        resolve({ code: code ?? 1, out })
      })
      child.stdin.on('error', () => {})
      child.stdin.end(input ?? '')
    })
  }
  async step(args, failMessage, opts) {
    this.check()
    this.tail = []
    const r = await this.exec('docker', args, opts)
    this.check()
    if (r.code !== 0) throw new StepError(failMessage, [...this.tail])
    return r.out
  }

  // ---------- lifecycle
  start() {
    this.finished = (this.dryRun ? this.runDry() : this.runReal()).then(
      () => {},
      () => {},
    )
    return this.finished
  }

  async cancel() {
    if (this.done) return
    this.cancelled = true
    this.log(`run ${this.id}: cancelling`)
    for (const c of this.children) c.kill('SIGTERM')
    if (!this.dryRun) await this.exec('docker', ['rm', '-f', `${this.project}-k6`], { quiet: true })
    await this.finished
  }

  writeFiles() {
    this.dir = realpathSync(mkdtempSync(join(tmpdir(), 'infralens-run-')))
    for (const f of this.files) {
      const p = join(this.dir, f.path)
      // the run dir stays 0700; build contexts inside it must be readable by the image's USER
      mkdirSync(dirname(p), { recursive: true, mode: DIR_MODE })
      writeFileSync(p, f.content, { mode: fileMode(f.path) })
    }
  }

  async runReal() {
    let stopStats = () => {}
    try {
      this.setPhase('preparing', 'Writing files and checking the compose project')
      this.writeFiles()
      if (this.placeholders.length) this.emit('log', { line: `placeholder apps added for: ${this.placeholders.join(', ')}` })
      const composeFile = join(this.dir, COMPOSE_NAMES.find((n) => this.files.some((f) => f.path === n)))
      const base = ['compose', '-p', this.project, '--project-directory', this.dir, '-f', composeFile]
      this.composeArgs = base
      // the resolved config contains .env values: keep it out of logs and error tails
      let json = ''
      await this.step([...base, 'config', '--format', 'json'], 'compose.yaml is not valid (docker compose config failed)', { onStdout: (l) => (json += l + '\n') })
      const cfg = JSON.parse(json)
      const problems = checkComposeConfig(cfg, this.dir)
      if (problems.length) throw new StepError('The compose project uses features the helper does not run', problems)
      if (!cfg.services?.[this.plan.entry.service]) throw new StepError(`Service "${this.plan.entry.service}" is not in compose.yaml`, [])
      const override = join(this.dir, '.infralens-override.yaml')
      writeFileSync(override, noPortsOverride(publishingServices(cfg)))
      this.composeArgs = [...base, '-f', override]
      const network = cfg.networks?.default?.name ?? `${this.project}_default`

      this.setPhase('building', 'Building images (docker compose build)')
      await this.step([...this.composeArgs, 'build'], 'Building the images failed', { onLine: (line) => this.emit('log', { line }) })

      this.setPhase('starting', 'Starting containers and waiting for health checks (docker compose up --wait)')
      await this.step([...this.composeArgs, 'up', '-d', '--wait', '--wait-timeout', '180'], 'The stack did not start or a health check failed', {
        onLine: (line) => this.emit('log', { line }),
      })

      this.setPhase('warming', `Getting k6 ready (${K6_IMAGE})`)
      const have = await this.exec('docker', ['image', 'inspect', K6_IMAGE], { quiet: true })
      if (have.code !== 0) await this.step(['pull', K6_IMAGE], `Could not pull ${K6_IMAGE}`, { onLine: (line) => this.emit('log', { line }) })
      const ids = (await this.step([...this.composeArgs, 'ps', '-q'], 'Could not list the containers')).split('\n').filter(Boolean)

      // per-service CPU / memory: one `docker stats --no-stream` sample after another
      let latest = {}
      let statsOn = true
      stopStats = () => (statsOn = false)
      void (async () => {
        while (statsOn && ids.length) {
          const r = await this.exec('docker', ['stats', '--no-stream', '--format', '{{json .}}', ...ids], { quiet: true, timeoutMs: 10000 })
          if (r.code === 0) latest = parseStats(r.out, this.project)
          else await sleep(1000)
        }
      })()

      this.setPhase('running', `Sending traffic to ${this.plan.entry.service}:${this.plan.entry.port} (up to ${peakRate(this.plan)} req/s for ${this.plan.durationS} s)`)
      const agg = createAggregator()
      const send = (points) => {
        for (const p of points) if (p.t < this.plan.durationS) this.emit('point', { ...p, offered: Math.round(targetRateAt(this.plan, p.t + 0.5)), svc: latest })
      }
      const tick = setInterval(() => send(agg.flush()), 1000)
      this.tail = []
      const k6 = await this.exec(
        'docker',
        ['run', '--rm', '-i', '--name', `${this.project}-k6`, '--network', network, K6_IMAGE, 'run', '--quiet', '--no-summary', '--out', 'json=/dev/stdout', '-'],
        { input: k6Script(this.plan), onStdout: (l) => agg.push(l) },
      )
      clearInterval(tick)
      stopStats()
      this.check()
      send(agg.flush(true))
      if (k6.code !== 0 && k6.code !== 99) throw new StepError(`k6 exited with code ${k6.code}`, [...this.tail])

      await this.teardown('done')
    } catch (e) {
      stopStats()
      await this.fail(e)
    }
  }

  async fail(e) {
    if (e instanceof Cancelled || this.cancelled) return this.teardown('cancelled')
    const message = e instanceof StepError ? e.message : `Unexpected error: ${e?.message ?? e}`
    const logTail = e instanceof StepError ? e.tail : []
    this.log(`run ${this.id}: ${message}`)
    for (const l of logTail.slice(-8)) this.log(`  │ ${l}`)
    return this.teardown('error', { message, logTail })
  }

  async teardown(final, extra = {}) {
    this.setPhase('stopping', 'Removing containers, volumes and built images')
    if (!this.dryRun && this.dir) {
      const q = { quiet: true }
      await this.exec('docker', ['rm', '-f', `${this.project}-k6`], q)
      // --rmi local removes the images Compose built for this project (they carry no labels, so
      // a label filter alone misses them); the name filter below catches anything left over
      await this.exec('docker', [...(this.composeArgs ?? ['compose', '-p', this.project]), 'down', '-v', '--remove-orphans', '--rmi', 'local', '-t', '5'], q)
      const imgs = await this.exec('docker', ['image', 'ls', '-q', '--filter', `reference=${this.project}-*`], q)
      const ids = [...new Set(imgs.out.split('\n').filter(Boolean))]
      if (ids.length) await this.exec('docker', ['image', 'rm', '-f', ...ids], q)
      const left = await this.exec('docker', ['ps', '-aq', '--filter', `label=com.docker.compose.project=${this.project}`], q)
      if (left.out.trim()) this.log(`run ${this.id}: warning, containers left behind: ${left.out.trim().split('\n').join(' ')}`)
    }
    if (this.dir) rmSync(this.dir, { recursive: true, force: true })
    this.dir = null
    const messages = { done: 'Finished; everything was removed', cancelled: 'Cancelled; everything was removed', error: extra.message }
    this.setPhase(final, messages[final], extra)
  }

  // ---------- dry run: same events, synthetic numbers, no Docker
  async runDry() {
    try {
      this.setPhase('preparing', 'Dry run: writing files (no Docker)')
      this.writeFiles()
      await sleep(400)
      this.check()
      this.setPhase('building', 'Dry run: pretending to build images')
      for (const f of this.files.filter((x) => x.path.endsWith('Dockerfile'))) {
        this.emit('log', { line: `[dry-run] build ${f.path}` })
        await sleep(250)
        this.check()
      }
      this.setPhase('starting', 'Dry run: pretending to start containers')
      await sleep(600)
      this.check()
      this.setPhase('warming', 'Dry run: getting k6 ready')
      await sleep(400)
      this.check()
      this.setPhase('running', `Dry run: synthetic traffic to ${this.plan.entry.service}:${this.plan.entry.port}`)
      const services = [...new Set([this.plan.entry.service, ...this.placeholders])]
      const cap = Math.max(5, peakRate(this.plan) * 0.75)
      for (let t = 0; t < this.plan.durationS; t++) {
        await sleep(1000)
        this.check()
        const offered = Math.round(targetRateAt(this.plan, t + 0.5))
        const rho = offered / cap
        const ok = Math.min(offered, Math.round(cap))
        const errorPct = offered ? Math.round(((offered - ok) / offered) * 1000) / 10 : 0
        const p50 = Math.round((4 + 10 * Math.pow(Math.min(rho, 1), 4) + (rho > 1 ? 150 * (rho - 1) : 0)) * 10) / 10
        const svc = Object.fromEntries(services.map((s, i) => [s, { cpu: Math.round(Math.min(98, (rho * 90) / (i + 1)) * 10) / 10, memMb: 40 + 10 * i + Math.round(rho * 20) }]))
        this.emit('point', { t, rps: offered, ok, p50, p95: Math.round(p50 * 2.4 * 10) / 10, errorPct, dropped: 0, offered, svc })
      }
      await this.teardown('done')
    } catch (e) {
      await this.fail(e)
    }
  }
}
