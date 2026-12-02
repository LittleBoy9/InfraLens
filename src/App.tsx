import { useCallback, useEffect, useState } from 'react'
import { X } from 'lucide-react'
import type { SourceFile } from './core/model/build'
import type { ViewMode } from './core/model/view'
import { detectFormat } from './core/adapters/detect'
import { decodeShare, isShareHash, SHARE_ERRORS } from './lib/share'
import { Landing } from './features/landing/Landing'
import { Workspace } from './features/viewer/Workspace'
import { Builder } from './features/builder/Builder'
import type { Design } from './features/builder/design'
import { designFromShare } from './features/builder/shareDesign'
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
  const [opening, setOpening] = useState(() => isShareHash(window.location.hash))
  const [shareError, setShareError] = useState<string | null>(null)
  /** builder design opened from a link (kept out of localStorage until the user keeps it) */
  const [linkedDesign, setLinkedDesign] = useState<Design | null>(null)
  /** bumped per opened link, so a second link remounts the screen with its own data */
  const [linkKey, setLinkKey] = useState(0)

  useEffect(() => {
    let live = true
    const open = async () => {
      const hash = window.location.hash
      if (!isShareHash(hash)) return
      setOpening(true)
      const r = await decodeShare(hash).catch(() => ({ kind: 'error' as const, message: SHARE_ERRORS.corrupt }))
      if (!live || hash !== window.location.hash) return
      setOpening(false)
      if (!r) return
      if (r.kind === 'project' && r.project.files.some((f) => detectFormat(f))) {
        setShareError(null)
        setLinkKey((k) => k + 1)
        setBuilding(false)
        setLoaded({ files: r.project.files, name: r.project.name, mode: r.project.mode, root: r.project.root })
        return
      }
      const design = r.kind === 'design' ? designFromShare(r.design) : null
      if (design) {
        setShareError(null)
        setLinkKey((k) => k + 1)
        setLoaded(null)
        setLinkedDesign(design)
        setBuilding(true)
        return
      }
      setShareError(r.kind === 'error' ? r.message : SHARE_ERRORS.shape)
      clearHash()
    }
    void open()
    const onHash = () => void open()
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

  if (opening) return <div className="app-opening">Opening shared link…</div>
  if (loaded)
    return (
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
  if (building)
    return (
      <Builder
        key={linkKey}
        theme={theme}
        onTheme={toggle}
        onExit={() => {
          clearHash()
          setLinkedDesign(null)
          setBuilding(false)
        }}
        onSimulate={(files, name) => setLoaded({ files, name, fromBuilder: true })}
        fromLink={linkedDesign ?? undefined}
        onLinkEdit={setLinkedDesign}
        onKeepLink={keepLinkedDesign}
      />
    )
  return (
    <>
      <Landing
        theme={theme}
        onTheme={toggle}
        onBuild={() => {
          setShareError(null)
          setBuilding(true)
        }}
        onLoad={(files, name) => {
          setShareError(null)
          setLoaded({ files, name })
        }}
      />
      {shareError ? (
        <div className="app-toast" role="alert">
          <span>
            <b>Could not open the link.</b> {shareError}
          </span>
          <button className="btn ghost icon" onClick={() => setShareError(null)} aria-label="Dismiss" title="Dismiss">
            <X size={15} />
          </button>
        </div>
      ) : null}
    </>
  )
}
