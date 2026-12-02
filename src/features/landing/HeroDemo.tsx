import { useEffect, useRef, useState } from 'react'
import { useReducedMotion } from '../../components/useReducedMotion'

/**
 * Landing-page hero: compose.yaml types itself on the left while the diagram
 * assembles on the right, then `docker compose up` runs and traffic flows.
 * Pure SVG/CSS, monochrome, loops; static final frame for reduced motion.
 */

const CODE = `services:
  proxy:
    image: nginx:1.27
    ports: ["443:443"]
    depends_on: [web, api]
  web:
    build: ./web
  api:
    build: ./api
    deploy: { replicas: 3 }
    depends_on:
      db: { condition: service_healthy }
      cache: { condition: service_started }
  db:
    image: postgres:16
    volumes: [pgdata:/var/lib/postgresql/data]
  cache:
    image: redis:7
`

interface N {
  id: string
  label: string
  sub: string
  x: number
  y: number
}

const NODES: N[] = [
  { id: 'proxy', label: 'proxy', sub: 'nginx · :443', x: 16, y: 150 },
  { id: 'web', label: 'web', sub: './web', x: 196, y: 52 },
  { id: 'api', label: 'api', sub: './api · ×3', x: 196, y: 248 },
  { id: 'db', label: 'db', sub: 'postgres:16', x: 376, y: 186 },
  { id: 'cache', label: 'cache', sub: 'redis:7', x: 376, y: 310 },
]
const EDGES: [string, string][] = [
  ['proxy', 'web'],
  ['proxy', 'api'],
  ['api', 'db'],
  ['api', 'cache'],
]
/** docker compose up order (dependencies first) */
const WAVES = [['db', 'cache', 'web'], ['api'], ['proxy']]
const W = 132
const H = 46

const CHAR_MS = 13
const WAVE_MS = 750
const TRAFFIC_MS = 4200
const HOLD_MS = 1400

function edgePath(a: N, b: N) {
  const x1 = a.x + W
  const y1 = a.y + H / 2
  const x2 = b.x
  const y2 = b.y + H / 2
  const mx = (x1 + x2) / 2
  return `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`
}

function highlight(line: string) {
  const m = /^(\s*)([\w-]+)(:)(.*)$/.exec(line)
  if (!m) return <span className="hl-v">{line}</span>
  return (
    <>
      {m[1]}
      <span className="hl-k">{m[2]}</span>
      <span className="hl-p">{m[3]}</span>
      <span className="hl-v">{m[4]}</span>
    </>
  )
}

export function HeroDemo() {
  const reduced = useReducedMotion()
  const typingEnd = CODE.length * CHAR_MS
  const upEnd = typingEnd + 400 + WAVES.length * WAVE_MS
  const loop = upEnd + TRAFFIC_MS + HOLD_MS
  const [animT, setAnimT] = useState(0)
  const animTRef = useRef(0)
  const root = useRef<HTMLDivElement>(null)
  // reduced motion: static final frame (diagram up, no moving packets)
  const t = reduced ? upEnd + 1000 : animT

  // RAF runs only while the demo is on screen and resumes where it paused
  useEffect(() => {
    if (reduced) return
    let raf = 0
    let start = 0
    const tick = (now: number) => {
      const v = (now - start) % loop
      animTRef.current = v
      setAnimT(v)
      raf = requestAnimationFrame(tick)
    }
    const play = () => {
      if (raf) return
      start = performance.now() - animTRef.current
      raf = requestAnimationFrame(tick)
    }
    const pause = () => {
      cancelAnimationFrame(raf)
      raf = 0
    }
    let io: IntersectionObserver | undefined
    if ('IntersectionObserver' in window && root.current) {
      io = new IntersectionObserver(([e]) => (e.isIntersecting ? play() : pause()))
      io.observe(root.current)
    } else play()
    return () => {
      pause()
      io?.disconnect()
    }
  }, [reduced, loop])

  const typed = CODE.slice(0, Math.min(CODE.length, Math.floor(t / CHAR_MS)))
  const lines = typed.split('\n')
  const appeared = (id: string) => typed.includes(`\n  ${id}:`) || (id === 'proxy' && typed.includes('  proxy:'))
  const upT = t - typingEnd - 400
  const waveIdx = upT < 0 ? -1 : Math.floor(upT / WAVE_MS)
  const status = (id: string): 'off' | 'starting' | 'up' => {
    const w = WAVES.findIndex((ws) => ws.includes(id))
    if (waveIdx < 0 || w > waveIdx) return 'off'
    return w === waveIdx && upT % WAVE_MS < WAVE_MS * 0.7 && t < upEnd ? 'starting' : 'up'
  }
  const traffic = t >= upEnd && t < upEnd + TRAFFIC_MS + HOLD_MS
  const byId = Object.fromEntries(NODES.map((n) => [n.id, n]))
  const doneWaves = Math.min(WAVES.length, Math.max(0, waveIdx + (upT % WAVE_MS > WAVE_MS * 0.7 ? 1 : 0)))
  const rps = traffic ? Math.round(Math.min(1, (t - upEnd) / 1600) * 1240) : 0

  let term: React.ReactNode
  if (t < typingEnd) term = <>infralens view ./compose.yaml<span className="caret" /></>
  else if (t < upEnd)
    term = (
      <>
        docker compose up <span className="term-dim">· {doneWaves}/{WAVES.length} steps</span>
        <span className="caret" />
      </>
    )
  else
    term = (
      <>
        load test <span className="term-dim">·</span> {rps.toLocaleString()} req/s <span className="term-dim">· p95 38 ms · 0 errors</span>
      </>
    )

  return (
    <div className="hero-demo" ref={root} aria-label="Animated example: a compose file turning into a live diagram" role="img">
      <div className="hd-bar">
        <span className="hd-dots">
          <i />
          <i />
          <i />
        </span>
        <span className="hd-tab on">compose.yaml</span>
        <span className="hd-tab">diagram</span>
        <span className="hd-spacer" />
        <span className={`hd-badge ${t >= upEnd ? 'live' : ''}`}>{t >= upEnd ? 'running' : t >= typingEnd ? 'starting' : 'parsing'}</span>
      </div>
      <div className="hd-body">
        <pre className="hd-code" aria-hidden>
          {lines.map((l, i) => (
            <div key={i} className="hd-line">
              <span className="hd-ln">{i + 1}</span>
              <span>
                {highlight(l)}
                {i === lines.length - 1 && t < typingEnd ? <span className="caret" /> : null}
              </span>
            </div>
          ))}
        </pre>
        <svg className="hd-graph" viewBox="0 0 528 380" aria-hidden>
          <defs>
            <pattern id="hd-dots" width="18" height="18" patternUnits="userSpaceOnUse">
              <circle cx="1" cy="1" r="1" className="hd-gridpt" />
            </pattern>
          </defs>
          <rect width="528" height="380" fill="url(#hd-dots)" />
          {EDGES.map(([a, b]) => {
            const show = appeared(a) && appeared(b)
            const d = edgePath(byId[a], byId[b])
            const live = !reduced && traffic && status(a) === 'up' && status(b) === 'up'
            return (
              <g key={a + b} className={`hd-edge ${show ? 'show' : ''} ${live ? 'live' : ''}`}>
                <path d={d} pathLength={1} />
                {live
                  ? [0, 0.33, 0.66].map((off) => (
                      <circle key={off} r="3" className="hd-packet">
                        <animateMotion dur="1.2s" begin={`${off * 1.2}s`} repeatCount="indefinite" path={d} />
                      </circle>
                    ))
                  : null}
              </g>
            )
          })}
          {NODES.map((n) => {
            const st = status(n.id)
            return (
              <g key={n.id} className={`hd-node ${appeared(n.id) ? 'show' : ''} s-${st}`} transform={`translate(${n.x},${n.y})`}>
                <rect width={W} height={H} rx="9" className="hd-node-box" />
                <text x="14" y="20" className="hd-node-label">
                  {n.label}
                </text>
                <text x="14" y="35" className="hd-node-sub">
                  {n.sub}
                </text>
                <g transform={`translate(${W - 16},${H / 2})`} className="hd-status">
                  {st === 'starting' ? <circle r="5" className="hd-spin" pathLength={1} /> : st === 'up' ? <path d="M-4,0 L-1,3 L4,-3" className="hd-check" /> : null}
                </g>
              </g>
            )
          })}
        </svg>
      </div>
      <div className="hd-term">
        <span className="term-prompt">$</span> {term}
      </div>
    </div>
  )
}
