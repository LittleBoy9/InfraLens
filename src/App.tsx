import { useEffect, useState } from 'react'
import type { SourceFile } from './core/model/build'
import { Landing } from './features/landing/Landing'
import { Workspace } from './features/viewer/Workspace'
import { Builder } from './features/builder/Builder'
import './styles/app.css'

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

  if (loaded)
    return (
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
  if (building)
    return (
      <Builder
        theme={theme}
        onTheme={toggle}
        onExit={() => setBuilding(false)}
        onSimulate={(files, name) => setLoaded({ files, name, fromBuilder: true })}
      />
    )
  return <Landing theme={theme} onTheme={toggle} onBuild={() => setBuilding(true)} onLoad={(files, name) => setLoaded({ files, name })} />
}
