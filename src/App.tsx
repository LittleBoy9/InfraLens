import { lazy, Suspense, useCallback, useEffect, useState, useTransition } from 'react'
import { X } from 'lucide-react'
import type { SourceFile } from './core/model/build'
import type { ViewMode } from './core/model/view'
import { detectFormat } from './core/adapters/detect'
import { decodeShare, isShareHash, SHARE_ERRORS } from './lib/share'
import { EXAMPLES, parseDeepLink } from './samples/registry'
import { Landing } from './features/landing/Landing'
import type { Design } from './features/builder/design'
import { ScreenBoundary, ScreenFallback, ScreenProgress } from './components/ScreenLoader'
import { loadBuilder, loadViewer, preloadScreen } from './screens'
import './styles/app.css'

// code-split: the landing page doesn't download React Flow / ELK until a screen needs them
const Workspace = lazy(() => loadViewer().then((m) => ({ default: m.Workspace })))
const Builder = lazy(() => loadBuilder().then((m) => ({ default: m.Builder })))

type Theme = 'dark' | 'light'
type Screen = 'viewer' | 'builder'

function initialTheme(): Theme {
  try {
    const t = localStorage.getItem('infralens-theme')
    if (t === 'dark' || t === 'light') return t
  } catch {
    /* storage unavailable */
  }
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
}

/** drop a share fragment from the address bar (going back to the start page, or a link that failed) */
function clearHash() {
  if (window.location.hash) history.replaceState(history.state, '', window.location.pathname + window.location.search)
}

export default function App() {
  const [theme, setTheme] = useState<Theme>(initialTheme)
  const [loaded, setLoaded] = useState<{ files: SourceFile[]; name: string; fromBuilder?: boolean; mode?: ViewMode; root?: string } | null>(null)
  const [building, setBuilding] = useState(false)
  // share links (#v1:p=… / #v1:b=…): decoded on start and when the fragment changes. The hash stays
  // in the address bar so a reload reopens the same thing; going back to the start page clears it.
  const [opening, setOpening] = useState(() => {
    const deep = parseDeepLink(window.location.hash)
    return isShareHash(window.location.hash) || (!!deep && 'example' in deep)
  })
  const [shareError, setShareError] = useState<string | null>(null)
  /** builder design opened from a link (kept out of localStorage until the user keeps it) */
  const [linkedDesign, setLinkedDesign] = useState<Design | null>(null)
  /** bumped per opened link, so a second link remounts the screen with its own data */
  const [linkKey, setLinkKey] = useState(0)

  // screen switches run as transitions: the current screen stays up (with a top progress bar)
  // while a lazy chunk downloads, instead of blanking to a fallback
  const [pending, startTransition] = useTransition()
  const [target, setTarget] = useState<Screen>('viewer')
  const go = (to: Screen, update: () => void) => {
    setTarget(to)
    startTransition(update)
  }

  useEffect(() => {
    let live = true
    const openLink = async () => {
      const hash = window.location.hash
      // clean deep links for guides and posts: #example=<id> opens a sample, #builder[=aws] the builder
      const deep = parseDeepLink(hash)
      if (deep && 'example' in deep) {
        const ex = EXAMPLES[deep.example]
        setOpening(true)
        preloadScreen('viewer')
        const files = await ex.load().catch(() => null)
        if (!live || hash !== window.location.hash) return
        setOpening(false)
        if (!files) {
          setShareError(SHARE_ERRORS.corrupt)
          clearHash()
          return
        }
        setShareError(null)
        setTarget('viewer')
        setLinkKey((k) => k + 1)
        setBuilding(false)
        setLoaded({ files, name: ex.name, mode: ex.mode })
        return
      }
      if (deep && 'builder' in deep) {
        try {
          // same key as TARGET_STORE in features/builder/targets.ts (not imported: keeps the builder out of the landing chunk)
          localStorage.setItem('infralens-builder-target', deep.builder)
        } catch {
          /* storage unavailable: the builder opens on its default target */
        }
        preloadScreen('builder')
        setShareError(null)
        setTarget('builder')
        setLinkKey((k) => k + 1)
        setLoaded(null)
        setLinkedDesign(null)
        setBuilding(true)
        return
      }
      if (!isShareHash(hash)) return
      setOpening(true)
      const r = await decodeShare(hash).catch(() => ({ kind: 'error' as const, message: SHARE_ERRORS.corrupt }))
      if (!live || hash !== window.location.hash) return
      if (!r) {
        setOpening(false)
        return
      }
      if (r.kind === 'project' && r.project.files.some((f) => detectFormat(f))) {
        preloadScreen('viewer')
        setShareError(null)
        setTarget('viewer')
        setLinkKey((k) => k + 1)
        setBuilding(false)
        setLoaded({ files: r.project.files, name: r.project.name, mode: r.project.mode, root: r.project.root })
        setOpening(false)
        return
      }
      if (r.kind === 'design') {
        // the builder's validation code (templates) is loaded only for design links
        preloadScreen('builder')
        const { designFromShare } = await import('./features/builder/shareDesign')
        if (!live || hash !== window.location.hash) return
        const design = designFromShare(r.design)
        if (design) {
          setShareError(null)
          setTarget('builder')
          setLinkKey((k) => k + 1)
          setLoaded(null)
          setLinkedDesign(design)
          setBuilding(true)
          setOpening(false)
          return
        }
      }
      setOpening(false)
      setShareError(r.kind === 'error' ? r.message : SHARE_ERRORS.shape)
      clearHash()
    }
    void openLink()
    const onHash = () => void openLink()
    window.addEventListener('hashchange', onHash)
    return () => {
      live = false
      window.removeEventListener('hashchange', onHash)
    }
  }, [])

  const keepLinkedDesign = useCallback(() => {
    setLinkedDesign(null)
    clearHash()
  }, [])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try {
      localStorage.setItem('infralens-theme', theme)
    } catch {
      /* ignore */
    }
  }, [theme])

  const toggle = () => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))
  const home = () => {
    clearHash()
    setLinkedDesign(null)
    setLoaded(null)
    setBuilding(false)
  }

  if (opening) return <div className="app-opening">Opening shared link…</div>

  let screen
  if (loaded)
    screen = (
      <Workspace
        key={`${linkKey}:${loaded.name}:${loaded.files.length}`}
        files={loaded.files}
        name={loaded.name}
        initialMode={loaded.mode}
        initialRoot={loaded.root}
        theme={theme}
        onTheme={toggle}
        backLabel={loaded.fromBuilder ? 'Back to builder' : undefined}
        onReset={() => {
          if (!loaded.fromBuilder) clearHash()
          setLoaded(null)
        }}
      />
    )
  else if (building)
    screen = (
      <Builder
        key={linkKey}
        theme={theme}
        onTheme={toggle}
        onExit={() => {
          clearHash()
          setLinkedDesign(null)
          setBuilding(false)
        }}
        onSimulate={(files, name) => go('viewer', () => setLoaded({ files, name, fromBuilder: true }))}
        fromLink={linkedDesign ?? undefined}
        onLinkEdit={setLinkedDesign}
        onKeepLink={keepLinkedDesign}
      />
    )
  else
    screen = (
      <Landing
        theme={theme}
        onTheme={toggle}
        onPreload={preloadScreen}
        onBuild={() => {
          setShareError(null)
          go('builder', () => setBuilding(true))
        }}
        onLoad={(files, name) => {
          setShareError(null)
          go('viewer', () => setLoaded({ files, name }))
        }}
      />
    )

  const label = target === 'viewer' ? 'Loading viewer…' : 'Loading builder…'
  return (
    <ScreenBoundary onHome={home}>
      <Suspense fallback={<ScreenFallback label={label} />}>{screen}</Suspense>
      {pending && <ScreenProgress label={label} />}
      {shareError && !loaded && !building ? (
        <div className="app-toast" role="alert">
          <span>
            <b>Could not open the link.</b> {shareError}
          </span>
          <button className="btn ghost icon" onClick={() => setShareError(null)} aria-label="Dismiss" title="Dismiss">
            <X size={15} />
          </button>
        </div>
      ) : null}
    </ScreenBoundary>
  )
}
