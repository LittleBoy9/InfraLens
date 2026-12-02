import { lazy, Suspense, useEffect, useState, useTransition } from 'react'
import type { SourceFile } from './core/model/build'
import { Landing } from './features/landing/Landing'
import { ScreenBoundary, ScreenFallback, ScreenProgress } from './components/ScreenLoader'
import { loadBuilder, loadViewer, preloadScreen } from './screens'
import './styles/app.css'

// code-split: the landing page doesn't download React Flow / ELK until a screen needs them
const Workspace = lazy(() => loadViewer().then((m) => ({ default: m.Workspace })))
const Builder = lazy(() => loadBuilder().then((m) => ({ default: m.Builder })))

type Theme = 'dark' | 'light'

function initialTheme(): Theme {
  try {
    const t = localStorage.getItem('infralens-theme')
    if (t === 'dark' || t === 'light') return t
  } catch {
    /* storage unavailable */
  }
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
}

export default function App() {
  const [theme, setTheme] = useState<Theme>(initialTheme)
  const [loaded, setLoaded] = useState<{ files: SourceFile[]; name: string; fromBuilder?: boolean } | null>(null)
  const [building, setBuilding] = useState(false)

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try {
      localStorage.setItem('infralens-theme', theme)
    } catch {
      /* ignore */
    }
  }, [theme])

  const toggle = () => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))
  // screen switches run as transitions: the current screen stays up (with a top progress bar)
  // while a lazy chunk downloads, instead of blanking to a fallback
  const [pending, startTransition] = useTransition()
  const [target, setTarget] = useState<'viewer' | 'builder'>('viewer')
  const open = (to: 'viewer' | 'builder', update: () => void) => {
    setTarget(to)
    startTransition(update)
  }
  const home = () => {
    setLoaded(null)
    setBuilding(false)
  }

  let screen
  if (loaded)
    screen = (
      <Workspace
        key={loaded.name + loaded.files.length}
        files={loaded.files}
        name={loaded.name}
        theme={theme}
        onTheme={toggle}
        backLabel={loaded.fromBuilder ? 'Back to builder' : undefined}
        onReset={() => setLoaded(null)}
      />
    )
  else if (building)
    screen = (
      <Builder
        theme={theme}
        onTheme={toggle}
        onExit={() => setBuilding(false)}
        onSimulate={(files, name) => open('viewer', () => setLoaded({ files, name, fromBuilder: true }))}
      />
    )
  else
    screen = (
      <Landing
        theme={theme}
        onTheme={toggle}
        onPreload={preloadScreen}
        onBuild={() => open('builder', () => setBuilding(true))}
        onLoad={(files, name) => open('viewer', () => setLoaded({ files, name }))}
      />
    )

  const label = target === 'viewer' ? 'Loading viewer…' : 'Loading builder…'
  return (
    <ScreenBoundary onHome={home}>
      <Suspense fallback={<ScreenFallback label={label} />}>{screen}</Suspense>
      {pending && <ScreenProgress label={label} />}
    </ScreenBoundary>
  )
}
