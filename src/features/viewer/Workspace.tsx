import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ReactFlowProvider } from '@xyflow/react'
import { ArrowDown, ArrowRight, Download, Wand2, Eye, Flame, GitCompare, Hammer, Layers, Moon, Sun, Tag, Upload } from 'lucide-react'
import { buildProject, type SourceFile } from '../../core/model/build'
import { computeView, type ViewMode } from '../../core/model/view'
import type { DirectionChoice } from '../../core/model/layout'
import { Diagram, type DiagramHandle } from './diagram/Diagram'
import type { SimState, SimStatus } from './diagram/context'
import { Sidebar } from './Sidebar'
import { DetailsPanel } from './DetailsPanel'
import { SimBar, type SimControl } from './SimBar'
import { Logo } from '../../components/Logo'
import { useCompare, type CompareInput } from './diff/useCompare'
import { CompareDialog } from './diff/CompareDialog'
import { DiffBar } from './diff/DiffBar'
import { DiffSidebar } from './diff/DiffSidebar'
import { DiffDetails } from './diff/DiffDetails'

interface Props {
  files: SourceFile[]
  name: string
  theme: 'dark' | 'light'
  onTheme: () => void
  onReset: () => void
  /** label for the back button when opened from the builder */
  backLabel?: string
}

export function Workspace(props: Props) {
  return (
    <ReactFlowProvider>
      <WorkspaceInner {...props} />
    </ReactFlowProvider>
  )
}

function WorkspaceInner({ files, name, theme, onTheme, onReset, backLabel }: Props) {
  const [root, setRoot] = useState<string | undefined>(undefined)
  const project = useMemo(() => buildProject(files, root), [files, root])
  const [mode, setMode] = useState<ViewMode>('easy')
  const [direction, setDirection] = useState<DirectionChoice>('AUTO')
  const [selected, setSelected] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [sidebarHover, setSidebarHover] = useState<string | null>(null)
  const [showAllLabels, setShowAllLabels] = useState(false)
  const [simCtl, setSimCtl] = useState<SimControl | null>(null)
  const diagram = useRef<DiagramHandle>(null)

  // compare mode: the diagram shows both versions merged, sidebar/details show the changes
  const cmp = useCompare(project, name, mode)
  const [compareOpen, setCompareOpen] = useState(false)
  const shown = cmp.diff?.merged ?? project
  const view = useMemo(() => cmp.view ?? computeView(project, mode), [cmp.view, project, mode])
  const visibleIds = useMemo(() => new Set(view.nodes.map((n) => n.id)), [view])

  // ---------- simulation
  const order = useMemo(() => (simCtl?.kind === 'destroy' ? [...project.waves].reverse() : project.waves), [project, simCtl?.kind])

  const sim: SimState | null = useMemo(() => {
    if (!simCtl) return null
    const status = new Map<string, SimStatus>()
    order.forEach((w, i) => {
      const s: SimStatus = i < simCtl.step ? 'done' : i === simCtl.step ? 'active' : 'pending'
      for (const id of w) status.set(id, s)
    })
    // expanded modules aggregate their children
    for (const n of project.nodes.values()) {
      if (n.kind !== 'module' || !n.expanded) continue
      const kids = [...project.nodes.values()].filter((k) => k.modulePath.includes(n.id) && status.has(k.id)).map((k) => status.get(k.id)!)
      if (!kids.length) continue
      status.set(n.id, kids.every((k) => k === 'done') ? 'done' : kids.some((k) => k !== 'pending') ? 'active' : 'pending')
    }
    return { kind: simCtl.kind, status }
  }, [simCtl, order, project])

  // autoplay: advance one step per tick and stop on the last one. Keyed on the fields that affect
  // timing only, so toggling Follow mid-step doesn't restart the wait.
  const simPlaying = simCtl?.playing ?? false
  const simStep = simCtl?.step ?? -1
  const simSpeed = simCtl?.speed ?? 1
  useEffect(() => {
    if (!simPlaying || simStep >= order.length) return
    const t = setTimeout(
      () =>
        setSimCtl((s) => {
          if (!s) return s
          const step = Math.min(s.step + 1, order.length)
          return { ...s, step, playing: step < order.length }
        }),
      (simStep < 0 ? 500 : 1500) / simSpeed,
    )
    return () => clearTimeout(t)
  }, [simPlaying, simStep, simSpeed, order.length])

  // camera follow
  useEffect(() => {
    if (!simCtl?.follow) return
    if (simCtl.step < 0 || simCtl.step >= order.length) {
      diagram.current?.fit()
      return
    }
    const ids = order[simCtl.step].filter((id) => visibleIds.has(id))
    if (ids.length) diagram.current?.focusNodes(ids, { duration: 700 / Math.max(1, simCtl.speed / 1.5), maxZoom: 1 })
  }, [simCtl?.step, simCtl?.follow, simCtl?.speed, order, visibleIds])

  const startSim = (kind: 'apply' | 'destroy') => {
    setSelected(null)
    setSimCtl({ kind, step: -1, playing: true, speed: 1, follow: true })
  }

  // ---------- search
  const searchHits = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return null
    const hits = new Set<string>()
    for (const n of view.nodes) {
      if (n.id.toLowerCase().includes(q) || n.node.friendly.toLowerCase().includes(q)) {
        hits.add(n.id)
        if (n.parent) hits.add(n.parent)
      }
    }
    return hits
  }, [query, view])

  const pick = useCallback(
    (id: string) => {
      setSelected(id)
      if (visibleIds.has(id)) diagram.current?.focusNodes([id], { maxZoom: 1.2 })
    },
    [visibleIds],
  )

  // A hovered sidebar item can be filtered out by typing without a mouseleave ever firing,
  // so only honour the hover while the item still matches the query (same rule as Sidebar).
  const externalFocus = useMemo(() => {
    if (!sidebarHover || !visibleIds.has(sidebarHover)) return null
    const q = query.trim().toLowerCase()
    const n = shown.nodes.get(sidebarHover)
    if (q && (!n || (!n.id.toLowerCase().includes(q) && !n.friendly.toLowerCase().includes(q)))) return null
    return new Set([sidebarHover])
  }, [sidebarHover, visibleIds, query, shown])

  const ctx = useMemo(
    () => ({ project: shown, mode, selected, sim, searchHits, showAllLabels, diff: cmp.diagram }),
    [shown, mode, selected, sim, searchHits, showAllLabels, cmp.diagram],
  )

  const startCompare = (input: CompareInput) => {
    setCompareOpen(false)
    setSimCtl(null)
    setSelected(null)
    setQuery('')
    cmp.start(input)
  }
  const exitCompare = () => {
    setSelected(null)
    cmp.exit()
  }
  const comparing = !!cmp.diff
  const simBlocked = comparing ? 'Simulation is off while comparing versions. Exit compare first.' : undefined

  // keyboard shortcuts: never steal keys from form fields, browser shortcuts (⌘F, ⌘D…)
  // or a focused control (Space must still press the focused button)
  const simOpen = !!simCtl
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // (no defaultPrevented check: React Flow preventDefaults Space for its pan key)
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const el = e.target instanceof Element ? e.target : null
      if (el?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return
      if (e.key === 'Escape') {
        setSelected(null)
        setSimCtl(null)
      } else if (e.key === 'e') setMode('easy')
      else if (e.key === 'd') setMode('detailed')
      else if (e.key === 'f') diagram.current?.fit()
      else if (e.key === ' ' && simOpen && !el?.closest('button, a[href], [role="button"], summary')) {
        e.preventDefault()
        setSimCtl((s) => (s ? { ...s, playing: !s.playing } : s))
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [simOpen])

  return (
    <div className="ws">
      <header className="topbar">
        <button className="brand" onClick={onReset} title={backLabel ?? 'Upload something else'}>
          <Logo />
          <span>InfraLens</span>
        </button>
        <div className="topbar-project">
          <span className="mono">{name}</span>
          <span className="chip">
            {project.files.length} file{project.files.length === 1 ? '' : 's'}
          </span>
          {project.rootCandidates.length > 1 ? (
            <select className="input root-select" value={project.rootDir} onChange={(e) => {
                // a different root has different waves; a running sim/selection would point at stale steps
                setSimCtl(null)
                setSelected(null)
                setRoot(e.target.value)
              }} title="Which folder is the root module">
              {project.rootCandidates.map((c) => (
                <option key={c} value={c}>
                  root: {c || '/'}
                </option>
              ))}
            </select>
          ) : null}
        </div>

        <div className="topbar-center">
          <div className="seg">
            <button className={mode === 'easy' ? 'on' : ''} onClick={() => setMode('easy')} title="Architecture view: resources only, grouped by network (E)">
              <Eye size={14} /> Easy
            </button>
            <button className={mode === 'detailed' ? 'on' : ''} onClick={() => setMode('detailed')} title="Everything: variables, locals, outputs, data sources, every reference (D)">
              <Layers size={14} /> Detailed
            </button>
          </div>
          <div className="seg">
            <button className={direction === 'AUTO' ? 'on' : ''} onClick={() => setDirection('AUTO')} title="Pick the layout that fits the screen best">
              <Wand2 size={14} /> Auto
            </button>
            <button className={direction === 'RIGHT' ? 'on' : ''} onClick={() => setDirection('RIGHT')} title="Left to right">
              <ArrowRight size={14} />
            </button>
            <button className={direction === 'DOWN' ? 'on' : ''} onClick={() => setDirection('DOWN')} title="Top to bottom">
              <ArrowDown size={14} />
            </button>
          </div>
          <button className={`btn ghost ${showAllLabels ? 'on-toggle' : ''}`} onClick={() => setShowAllLabels((v) => !v)} title="Show which attribute each arrow comes from">
            <Tag size={14} /> Labels
          </button>
        </div>

        <div className="topbar-right">
          <button className={`btn ${comparing ? 'on-toggle' : ''}`} onClick={() => setCompareOpen(true)} title="Compare with another version (before / after)">
            <GitCompare size={14} /> Compare…
          </button>
          {/* a disabled button shows no tooltip in some browsers, so the wrapper carries it */}
          <span className="btn-tip" title={simBlocked}>
            <button className="btn primary" disabled={comparing} onClick={() => startSim('apply')} title={simBlocked ? undefined : `Animate ${project.verbs.upCmd} step by step`}>
              <Hammer size={14} /> {project.verbs.upLabel}
            </button>
          </span>
          <span className="btn-tip" title={simBlocked}>
            <button className="btn" disabled={comparing} onClick={() => startSim('destroy')} title={simBlocked ? undefined : `Animate ${project.verbs.downCmd} step by step`}>
              <Flame size={14} /> {project.verbs.downLabel}
            </button>
          </span>
          <button className="btn icon" onClick={() => diagram.current?.exportPng(`${name.replace(/[^\w.-]+/g, '_')}-${comparing ? 'diff' : mode}.png`)} title="Export PNG">
            <Download size={15} />
          </button>
          <button className="btn icon" onClick={onTheme} title="Toggle theme">
            {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
          </button>
          <button className="btn icon" onClick={onReset} title={backLabel ?? 'Upload other files'}>
            <Upload size={15} />
          </button>
        </div>
      </header>

      <div className="ws-body">
        {cmp.diff ? (
          <DiffSidebar diff={cmp.diff} selected={selected} onPick={pick} onHover={setSidebarHover} visibleIds={visibleIds} />
        ) : (
          <Sidebar
            project={project}
            query={query}
            onQuery={setQuery}
            onSubmitSearch={() => {
              if (searchHits?.size) {
                const first = view.nodes.find((n) => searchHits.has(n.id) && !n.isContainer) ?? view.nodes.find((n) => searchHits.has(n.id))
                if (first) pick(first.id)
              }
            }}
            selected={selected}
            onPick={pick}
            onHover={setSidebarHover}
            visibleIds={visibleIds}
          />
        )}
        <main className="canvas">
          {view.nodes.length === 0 ? (
            <div className="canvas-empty">
              <p>{comparing ? 'No differences to show.' : 'No resources found in the uploaded files.'}</p>
              {project.errors.length ? <p className="muted">{project.errors.length} parse errors. See the overview panel.</p> : null}
            </div>
          ) : (
            <Diagram ref={diagram} view={view} ctx={ctx} direction={direction} theme={theme} onSelect={setSelected} externalFocus={externalFocus} />
          )}
          {cmp.diff && cmp.names ? (
            <DiffBar diff={cmp.diff} names={cmp.names} onlyChanges={cmp.onlyChanges} onOnlyChanges={cmp.setOnlyChanges} onSwap={cmp.swap} onExit={exitCompare} />
          ) : (
            <div className="canvas-hint">
              {mode === 'easy' ? (
                <>
                  <b>Easy view</b>: {view.nodes.length} blocks. Variables, lookups &amp; glue resources are hidden ({view.hiddenCount}).
                </>
              ) : (
                <>
                  <b>Detailed view</b>: all {view.nodes.length} blocks and {view.edges.length} references.
                </>
            )}
          </div>
          )}
          {simCtl ? (
            <SimBar
              project={project}
              order={order}
              sim={simCtl}
              onChange={(c) => setSimCtl((s) => (s ? { ...s, ...c } : s))}
              onClose={() => setSimCtl(null)}
              onPick={pick}
            />
          ) : null}
        </main>
        {cmp.diff && cmp.names ? (
          <DiffDetails
            diff={cmp.diff}
            names={cmp.names}
            selected={selected}
            onPick={pick}
            onClose={() => setSelected(null)}
            visibleIds={visibleIds}
            onShowDetailed={() => setMode('detailed')}
          />
        ) : (
          <DetailsPanel
            project={project}
            selected={selected}
            onPick={pick}
            onClose={() => setSelected(null)}
            visibleIds={visibleIds}
            onShowDetailed={() => setMode('detailed')}
            onStartSim={() => startSim('apply')}
          />
        )}
      </div>
      {compareOpen ? <CompareDialog currentName={name} onCancel={() => setCompareOpen(false)} onCompare={startCompare} /> : null}
    </div>
  )
}
