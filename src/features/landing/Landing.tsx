import { useEffect, useRef, useState } from 'react'
import {
  ArrowRight, ArrowUpRight, Blocks, ClipboardPaste, FileArchive, FolderOpen, Gauge, Layers, Lock, Moon, MousePointerClick, PlayCircle, ShieldCheck, Star, Sun, Upload,
} from 'lucide-react'
import type { SourceFile } from '../../core/model/build'
import { readDataTransfer, readFileList } from '../../lib/files'
import { Logo } from '../../components/Logo'
import { HeroDemo } from './HeroDemo'
import { awsSample } from '../../samples/aws'
import { azureSample } from '../../samples/azure'
import { gcpSample } from '../../samples/gcp'
import { dockerSample } from '../../samples/docker'
import { kubernetesSample } from '../../samples/kubernetes'
import { cloudformationSample } from '../../samples/cloudformation'
import { detectFormat } from '../../core/adapters/detect'
import { FAQ, GUIDES, SITE } from '../../lib/seo'
import './landing.css'

interface Props {
  onLoad: (files: SourceFile[], name: string) => void
  onBuild: () => void
  /** warm up a lazily loaded screen when the user shows intent (hover / focus / drag) */
  onPreload?: (screen: 'viewer' | 'builder') => void
  theme: 'dark' | 'light'
  onTheme: () => void
}

const SAMPLES = [
  { id: 'docker', name: 'Compose web app', desc: 'Proxy, web, API, worker, Postgres, Redis and multi-stage Dockerfiles.', files: dockerSample, tag: 'compose.yaml', stats: '9 services · 2 Dockerfiles' },
  { id: 'aws', name: 'AWS three-tier', desc: 'VPC, public and private subnets, NAT, ALB, Auto Scaling, RDS, S3, IAM.', files: awsSample, tag: 'terraform', stats: '31 resources · 8 steps' },
  { id: 'azure', name: 'Azure AKS platform', desc: 'Resource group, VNet, AKS, ACR, PostgreSQL Flexible Server, Key Vault.', files: azureSample, tag: 'terraform', stats: '15 resources · 5 steps' },
  { id: 'gcp', name: 'GCP serverless', desc: 'Cloud Run, Pub/Sub, Cloud SQL, a local module and a registry module.', files: gcpSample, tag: 'opentofu', stats: '10 resources · 2 modules' },
  { id: 'kubernetes', name: 'Kubernetes shop', desc: 'Namespace, web and API Deployments, autoscaler, Postgres StatefulSet, Secrets, Ingress with TLS.', files: kubernetesSample, tag: 'kubernetes', stats: '15 objects · 5 steps' },
  { id: 'cloudformation', name: 'CloudFormation web stack', desc: 'VPC with NAT, ALB, ECS Fargate service, RDS PostgreSQL, S3, parameters, a condition and exports.', files: cloudformationSample, tag: 'cloudformation', stats: '34 resources · 8 steps' },
]

const FORMATS: { name: string; ext: string; soon?: boolean }[] = [
  { name: 'Terraform', ext: '.tf' },
  { name: 'OpenTofu', ext: '.tofu' },
  { name: 'Plan / state JSON', ext: 'tofu show -json' },
  { name: 'Docker Compose', ext: 'compose.yaml' },
  { name: 'Dockerfile', ext: 'Dockerfile' },
  { name: 'Kubernetes', ext: 'manifests .yaml' },
  { name: 'Helm', ext: 'Chart.yaml' },
  { name: 'Kustomize', ext: 'kustomization.yaml' },
  { name: 'CloudFormation', ext: 'template.yaml' },
  { name: 'GitHub Actions', ext: '.github/workflows' },
]

/** fade sections in as they scroll into view */
function useReveal() {
  useEffect(() => {
    const els = document.querySelectorAll<HTMLElement>('.reveal')
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches || !('IntersectionObserver' in window)) {
      els.forEach((e) => e.classList.add('in'))
      return
    }
    const io = new IntersectionObserver(
      (entries) =>
        entries.forEach((e) => {
          if (e.isIntersecting) {
            e.target.classList.add('in')
            io.unobserve(e.target)
          }
        }),
      { rootMargin: '0px 0px -8% 0px', threshold: 0.12 },
    )
    els.forEach((e) => io.observe(e))
    return () => io.disconnect()
  }, [])
}

export function Landing({ onLoad, onBuild, onPreload, theme, onTheme }: Props) {
  const [drag, setDrag] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [paste, setPaste] = useState<string | null>(null)
  const [scrolled, setScrolled] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const dirInput = useRef<HTMLInputElement>(null)
  const pasteOpener = useRef<HTMLElement | null>(null)
  useReveal()

  const openPaste = () => {
    pasteOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setPaste('')
  }
  const closePaste = () => {
    setPaste(null)
    pasteOpener.current?.focus()
  }

  useEffect(() => {
    const el = document.querySelector('.lp')
    const on = () => setScrolled((el?.scrollTop ?? 0) > 8)
    el?.addEventListener('scroll', on, { passive: true })
    return () => el?.removeEventListener('scroll', on)
  }, [])

  const finish = (files: SourceFile[], name: string) => {
    setBusy(false)
    if (!files.some((f) => detectFormat(f))) {
      setError('No supported files found. Upload Terraform/OpenTofu (.tf or a plan from tofu show -json), Docker Compose (compose.yaml), Dockerfiles or Kubernetes manifests, a folder, or a .zip of your repo.')
      return
    }
    onLoad(files, name)
  }

  const handle = async (p: Promise<SourceFile[]>, name: string) => {
    setBusy(true)
    setError(null)
    try {
      finish(await p, name)
    } catch (e) {
      setBusy(false)
      setError(`Could not read files: ${(e as Error).message}`)
    }
  }

  // one delegated listener: any element marked data-preload="viewer|builder" warms that chunk
  const preload = (e: { target: EventTarget }) => {
    const el = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-preload]') : null
    const screen = el?.dataset.preload
    if (screen === 'viewer' || screen === 'builder') onPreload?.(screen)
  }

  const go = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })

  return (
    <div className="lp" onPointerOver={preload} onFocus={preload} onDragEnter={preload}>
      {/* ------------------------------------------------ nav */}
      <header className={`lp-nav ${scrolled ? 'scrolled' : ''}`}>
        <div className="lp-wrap lp-nav-in">
          <button className="brand" onClick={() => document.querySelector('.lp')?.scrollTo({ top: 0, behavior: 'smooth' })}>
            <Logo size={22} />
            <span>InfraLens</span>
          </button>
          <nav className="lp-links">
            <button onClick={() => go('features')}>Features</button>
            <button onClick={() => go('formats')}>Formats</button>
            <button onClick={() => go('how')}>How it works</button>
            <button onClick={() => go('examples')}>Examples</button>
            <button onClick={() => go('faq')}>FAQ</button>
          </nav>
          <div className="lp-nav-right">
            <a className="btn ghost lp-star" href={SITE.repo} target="_blank" rel="noopener" title="InfraLens is open source: star it on GitHub">
              <Star size={15} /> <span>GitHub</span>
            </a>
            <button className="btn ghost icon" onClick={onTheme} title="Toggle theme" aria-label="Toggle theme">
              {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
            </button>
            <button className="btn" onClick={onBuild} data-preload="builder">
              Open builder
            </button>
            <button className="btn primary" onClick={() => go('upload')}>
              Upload code
            </button>
          </div>
        </div>
      </header>

      {/* ------------------------------------------------ hero */}
      <section className="lp-hero">
        <div className="lp-grid-bg" aria-hidden />
        <div className="lp-wrap">
          <button className="lp-eyebrow reveal" onClick={onBuild} data-preload="builder">
            <span className="lp-eyebrow-tag">New</span> Builder for Docker Compose and Terraform on AWS <ArrowRight size={13} />
          </button>
          <h1 className="lp-h1 reveal">
            Understand your infrastructure
            <br />
            <span className="lp-h1-dim">before you ship it.</span>
          </h1>
          <p className="lp-lead reveal">
            InfraLens turns Terraform, Docker Compose, Kubernetes, Helm, CloudFormation and GitHub Actions into an interactive architecture diagram, replays exactly how it deploys, and flags what's risky. All in your browser.
          </p>
          <div className="lp-ctas reveal">
            <button className="btn primary lg" onClick={() => go('upload')}>
              <Upload size={16} /> Upload your code
            </button>
            <button className="btn lg" onClick={onBuild} data-preload="builder">
              <Blocks size={16} /> Build from scratch
            </button>
          </div>
          <div className="lp-trust reveal">
            <span>
              <Lock size={13} /> Nothing leaves your browser
            </span>
            <span>
              <ShieldCheck size={13} /> No sign-up
            </span>
            <span className="mono">tf · compose · k8s · helm · cfn · actions</span>
          </div>
          <div className="lp-demo reveal">
            <HeroDemo />
          </div>
        </div>
      </section>

      {/* ------------------------------------------------ formats */}
      <section id="formats" className="lp-formats">
        <div className="lp-wrap">
          <p className="lp-kicker reveal">Reads the formats your repo already has</p>
          <div className="lp-format-row reveal">
            {FORMATS.map((f) => (
              <div key={f.name} className={`lp-format ${f.soon ? 'soon' : ''}`}>
                <b>{f.name}</b>
                <span className="mono">{f.soon ? 'coming soon' : f.ext}</span>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ------------------------------------------------ features */}
      <section id="features" className="lp-section">
        <div className="lp-wrap">
          <div className="lp-section-head reveal">
            <span className="lp-num">01</span>
            <h2>Everything a reviewer needs, on one canvas.</h2>
            <p>Built for engineers onboarding to a codebase, reviewing an infra PR, or explaining a system to the rest of the team.</p>
          </div>
          <div className="lp-bento">
            <article className="lp-card wide reveal">
              <div className="lp-card-vis vis-nest" aria-hidden>
                <div className="vn-box">
                  <span>vpc</span>
                  <div className="vn-box inner">
                    <span>subnet · private</span>
                    <div className="vn-row">
                      <i>api</i>
                      <i>worker</i>
                    </div>
                  </div>
                  <div className="vn-row">
                    <i>alb</i>
                    <i>rds</i>
                  </div>
                </div>
              </div>
              <div className="lp-card-text">
                <Layers size={18} />
                <h3>Two levels of detail</h3>
                <p>An architecture view that nests resources in their networks and subnets, and a full dependency graph with every variable, output and reference labelled.</p>
              </div>
            </article>
            <article className="lp-card reveal">
              <div className="lp-card-vis vis-steps" aria-hidden>
                {['network created', 'volume created', 'db healthy', 'api started', 'proxy started'].map((s, i) => (
                  <div key={s} style={{ animationDelay: `${i * 0.45}s` }}>
                    <span className="vs-check" /> {s}
                  </div>
                ))}
              </div>
              <div className="lp-card-text">
                <PlayCircle size={18} />
                <h3>Replay the deploy</h3>
                <p>Step through tofu apply, docker compose up or docker build in true dependency order, including what runs in parallel.</p>
              </div>
            </article>
            <article className="lp-card reveal">
              <div className="lp-card-vis vis-bars" aria-hidden>
                {[38, 72, 94, 21, 55].map((v, i) => (
                  <div key={i} className="vb-row">
                    <span className="mono">{['proxy', 'api', 'db', 'cache', 'web'][i]}</span>
                    <span className="vb-track">
                      <span className={`vb-fill ${v > 90 ? 'hot' : ''}`} style={{ '--v': `${v}%`, animationDelay: `${i * 0.12}s` } as React.CSSProperties} />
                    </span>
                  </div>
                ))}
              </div>
              <div className="lp-card-text">
                <Gauge size={18} />
                <h3>Load and throughput testing</h3>
                <p>Model traffic through your stack, find the bottleneck and the maximum sustainable request rate before you deploy.</p>
              </div>
            </article>
            <article className="lp-card reveal">
              <div className="lp-card-text">
                <MousePointerClick size={18} />
                <h3>Explain any block</h3>
                <p>Plain-English descriptions, what it depends on, what breaks if it changes, its settings and its source, one click away.</p>
              </div>
            </article>
            <article className="lp-card reveal">
              <div className="lp-card-text">
                <Blocks size={18} />
                <h3>Drag-and-drop builder</h3>
                <p>Compose a stack visually and get a validated compose.yaml, .env, NGINX config and starter Dockerfiles you can run.</p>
              </div>
            </article>
            <article className="lp-card full reveal">
              <div className="lp-card-text">
                <ShieldCheck size={18} />
                <h3>Catches mistakes early</h3>
                <p>Port clashes, dependency cycles, databases without volumes, unpinned images, exposed services and inline secrets.</p>
              </div>
            </article>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------ how */}
      <section id="how" className="lp-section">
        <div className="lp-wrap">
          <div className="lp-section-head reveal">
            <span className="lp-num">02</span>
            <h2>From repository to running system in three steps.</h2>
          </div>
          <ol className="lp-steps">
            {[
              { t: 'Drop your files', d: 'A folder, a .zip of the repo, single files or pasted code. Formats are detected and linked automatically.', c: 'infra/ · compose.yaml · api/Dockerfile' },
              { t: 'Explore the diagram', d: 'Switch between the architecture and the full graph. Hover to trace, click to read, search to jump.', c: 'easy ⇄ detailed' },
              { t: 'Simulate and test', d: 'Replay the deploy step by step, then push traffic through the design to find where it breaks.', c: '$ docker compose up' },
            ].map((s, i) => (
              <li key={s.t} className="lp-step reveal" style={{ transitionDelay: `${i * 80}ms` }}>
                <span className="lp-step-n mono">0{i + 1}</span>
                <h3>{s.t}</h3>
                <p>{s.d}</p>
                <code>{s.c}</code>
              </li>
            ))}
          </ol>
        </div>
      </section>

      {/* ------------------------------------------------ upload */}
      <section id="upload" className="lp-section">
        <div className="lp-wrap">
          <div className="lp-section-head reveal">
            <span className="lp-num">03</span>
            <h2>Try it on your own code.</h2>
            <p>Files are read locally with the browser's File API. Nothing is uploaded, logged or stored on a server.</p>
          </div>
          <div
            className={`lp-drop reveal ${drag ? 'drag' : ''} ${busy ? 'busy' : ''}`}
            data-preload="viewer"
            onDragOver={(e) => {
              e.preventDefault()
              setDrag(true)
            }}
            onDragLeave={() => setDrag(false)}
            onDrop={(e) => {
              e.preventDefault()
              setDrag(false)
              const first = e.dataTransfer.items?.[0]?.webkitGetAsEntry?.()
              handle(readDataTransfer(e.dataTransfer), first?.name ?? e.dataTransfer.files[0]?.name ?? 'upload')
            }}
            onClick={() => fileInput.current?.click()}
          >
            <div className="lp-drop-icon">
              <Upload size={20} />
            </div>
            <div className="lp-drop-title">{busy ? 'Reading files…' : 'Drop files, a folder or a .zip here'}</div>
            <div className="lp-drop-sub mono">.tf · .tofu · .tfvars · plan.json · compose.yaml · Dockerfile · .env · k8s .yaml</div>
            <div className="lp-drop-actions" onClick={(e) => e.stopPropagation()}>
              <button className="btn" onClick={() => fileInput.current?.click()}>
                <FileArchive size={15} /> Files or .zip
              </button>
              <button className="btn" onClick={() => dirInput.current?.click()}>
                <FolderOpen size={15} /> Folder
              </button>
              <button className="btn" onClick={openPaste}>
                <ClipboardPaste size={15} /> Paste code
              </button>
            </div>
            <input
              ref={fileInput}
              type="file"
              multiple
              accept=".tf,.tofu,.tfvars,.json,.yml,.yaml,.tpl,.properties,.zip,.env,.dockerfile,Dockerfile,Containerfile,Kustomization"
              hidden
              onChange={(e) => e.target.files?.length && handle(readFileList(e.target.files), e.target.files.length === 1 ? e.target.files[0].name : `${e.target.files.length} files`)}
            />
            <input
              ref={dirInput}
              type="file"
              hidden
              // @ts-expect-error non-standard but widely supported
              webkitdirectory=""
              onChange={(e) => {
                const fl = e.target.files
                if (!fl?.length) return
                const rel = (fl[0] as File & { webkitRelativePath: string }).webkitRelativePath
                handle(readFileList(fl), rel.split('/')[0] || 'folder')
              }}
            />
          </div>
          {error ? <div className="landing-error">{error}</div> : null}
        </div>
      </section>

      {/* ------------------------------------------------ examples */}
      <section id="examples" className="lp-section">
        <div className="lp-wrap">
          <div className="lp-section-head reveal">
            <span className="lp-num">04</span>
            <h2>Or open an example.</h2>
          </div>
          <div className="lp-examples" data-preload="viewer">
            {SAMPLES.map((s, i) => (
              <button key={s.id} className="lp-example reveal" style={{ transitionDelay: `${i * 60}ms` }} onClick={() => onLoad(s.files, s.name)}>
                <span className="lp-example-tag mono">{s.tag}</span>
                <span className="lp-example-name">
                  {s.name} <ArrowUpRight size={15} />
                </span>
                <span className="lp-example-desc">{s.desc}</span>
                <span className="lp-example-stats mono">{s.stats}</span>
              </button>
            ))}
          </div>
        </div>
      </section>

      {/* ------------------------------------------------ faq (same text as the JSON-LD FAQPage, src/lib/seo.ts) */}
      <section id="faq" className="lp-section">
        <div className="lp-wrap">
          <div className="lp-section-head reveal">
            <span className="lp-num">05</span>
            <h2>Questions people ask.</h2>
          </div>
          <div className="lp-faq">
            {FAQ.map((f) => (
              <details key={f.q} className="lp-faq-item">
                <summary>{f.q}</summary>
                <p>{f.a.split('`').map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part))}</p>
              </details>
            ))}
          </div>
        </div>
      </section>

      {/* ------------------------------------------------ final cta */}
      <section className="lp-final reveal">
        <div className="lp-wrap lp-final-in">
          <h2>See your stack the way it actually runs.</h2>
          <div className="lp-ctas">
            <button className="btn primary lg" onClick={() => go('upload')}>
              Upload your code
            </button>
            <button className="btn lg" onClick={onBuild} data-preload="builder">
              Open the builder
            </button>
          </div>
        </div>
      </section>

      <footer className="lp-footer">
        <div className="lp-wrap lp-footer-in">
          <span className="brand static">
            <Logo size={18} />
            <span>InfraLens</span>
          </span>
          <span className="muted">Client-side only. Your code never leaves the browser.</span>
          <span className="lp-footer-links">
            <button onClick={() => go('upload')}>Upload</button>
            <button onClick={onBuild} data-preload="builder">Builder</button>
            <button onClick={() => go('examples')}>Examples</button>
            <a href={SITE.repo} target="_blank" rel="noopener">GitHub</a>
          </span>
        </div>
        <nav className="lp-wrap lp-guides" aria-label="Guides">
          <span className="lp-guides-h">Guides</span>
          {GUIDES.map((g) => (
            <a key={g.slug} href={`${g.slug}/`}>
              {g.name}
            </a>
          ))}
        </nav>
        <div className="lp-wrap lp-legal">Free and open source under the GNU AGPL-3.0.</div>
      </footer>

      {paste !== null ? (
        <div
          className="modal-back"
          onClick={closePaste}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation()
              closePaste()
            } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && paste.trim()) {
              finish([{ path: guessPasteName(paste), content: paste }], 'pasted code')
            }
          }}
        >
          <div className="modal" role="dialog" aria-modal="true" aria-labelledby="paste-title" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <b id="paste-title">Paste Terraform, plan JSON, Compose, Dockerfile, Kubernetes or CloudFormation code</b>
              <span className="muted">The format is detected automatically.</span>
            </div>
            <textarea
              className="paste-area mono"
              autoFocus
              spellCheck={false}
              placeholder={'services:\n  api:\n    image: node:20\n    depends_on: [db]\n  db:\n    image: postgres:16'}
              value={paste}
              onChange={(e) => setPaste(e.target.value)}
              aria-label="Infrastructure code"
            />
            <div className="modal-foot">
              <button className="btn ghost" onClick={closePaste}>
                Cancel
              </button>
              <button className="btn primary" disabled={!paste.trim()} onClick={() => finish([{ path: guessPasteName(paste), content: paste }], 'pasted code')}>
                Visualize
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}

/** pick a file name so the right reader handles pasted code */
function guessPasteName(code: string) {
  if (/^\s*\{/.test(code)) return /"AWSTemplateFormatVersion"|"Type"\s*:\s*"(AWS|Alexa|Custom)::/.test(code) ? 'template.json' : 'plan.json'
  if (/^(AWSTemplateFormatVersion|Resources|Transform)\s*:/m.test(code) && /\bAWS::/.test(code)) return 'template.yaml'
  if (/^\s*(#.*\n\s*)*(ARG\s.*\n\s*)*FROM\s/i.test(code)) return 'Dockerfile'
  if (/^services\s*:/m.test(code)) return 'compose.yaml'
  if (/^apiVersion\s*:/m.test(code) && /^kind\s*:/m.test(code)) return 'manifest.yaml'
  return 'main.tf'
}
