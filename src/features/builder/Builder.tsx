import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Background, BackgroundVariant, Controls, ReactFlow, ReactFlowProvider, useReactFlow, type Connection, type EdgeChangeset, type NodeChangeset,
} from '@xyflow/react'
import '@xyflow/react/style.css'
import { AlertTriangle, CircleAlert, Download, Undo2, Eraser, FileCode, Gauge, LayoutTemplate, ListChecks, Moon, PlayCircle, SlidersHorizontal, Sun } from 'lucide-react'
import type { SourceFile } from '../../core/model/build'
import { Logo } from '../../components/Logo'
import { Icon } from '../../components/Icon'
import { EdgeMarkers } from '../../components/EdgeMarkers'
import { prefersReducedMotion } from '../../components/useReducedMotion'
import { CATEGORIES } from '../../core/model/catalog'
import { uid, type Design, type Link, type Service, type TargetId } from './design'
import type { Severity } from './validate'
import { defaultEntryId, findCapacity, runLoadTest, type LoadConfig, type LoadResult } from './loadModel'
import { templateById } from './templates'
import { BuilderContext, type BuilderCtx, type LinkEdge, type SvcNode } from './context'
import { LinkEdgeView, ServiceNode } from './builderNodes'
import { FilesPanel, Inspector, ProblemsPanel } from './panels'
import { AwsInspector } from './aws/AwsPanels'
import { migrateStored, TARGET_STORE, TARGETS, targetOf } from './targets'
import { downloadZip } from './download'
import { LoadPanel } from './LoadPanel'
import { ShareButton } from '../../components/ShareButton'
import { encodeDesign, linkFor } from '../../lib/share'
import { designForShare } from './shareDesign'
import './builder.css'

const DRAG_TYPE = 'application/x-infralens-template'

type Sel = { type: 'svc' | 'link'; id: string } | null

const nodeTypes = { svc: ServiceNode }
const edgeTypes = { link: LinkEdgeView }
/** camera moves are instant when the user asked for reduced motion */
const motionMs = (ms: number) => (prefersReducedMotion() ? 0 : ms)
type Tab = 'inspect' | 'files' | 'problems' | 'load'

interface Props {
  theme: 'dark' | 'light'
  onTheme: () => void
  onExit: () => void
  onSimulate: (files: SourceFile[], name: string) => void
  /** opened from a share link: start from this design and don't save it in this browser until the user keeps it */
  fromLink?: Design
  /** while `fromLink` is set: every edit, so going to the viewer and back keeps it (must be stable) */
  onLinkEdit?: (d: Design) => void
  /** the user chose to keep the shared design as their own */
  onKeepLink?: () => void
}

interface CanvasProps {
  services: Service[]
  sel: Sel
  edges: LinkEdge[]
  ctx: BuilderCtx
  theme: 'dark' | 'light'
  onPick: (id: string) => void
  onRemove: (ids: Set<string>) => void
  onCommit: (moved: { id: string; position: { x: number; y: number } }[]) => void
  onEdgesChange: (changes: EdgeChangeset<LinkEdge>) => void
  onConnect: (c: Connection) => void
  isValidConnection: (c: { source: string | null; target: string | null }) => boolean
  onPaneClick: () => void
}

const toNode = (s: Service, selected: boolean, prev?: SvcNode): SvcNode => ({
  ...prev,
  id: s.id,
  type: 'svc',
  position: prev?.dragging ? prev.position : { x: s.x, y: s.y },
  data: { svc: s },
  selected,
})

/**
 * The canvas owns the live card positions. While a card is dragged only this
 * component re-renders (every frame); the design gets the final position once,
 * when the drag ends. Untouched cards keep the same object, so they skip rendering.
 */
const Canvas = memo(function Canvas({ services, sel, edges, ctx, theme, onPick, onRemove, onCommit, onEdgesChange, onConnect, isValidConnection, onPaneClick }: CanvasProps) {
  const [nodes, setNodes] = useState<SvcNode[]>(() => services.map((s) => toNode(s, sel?.type === 'svc' && sel.id === s.id)))
  // sync from props while rendering (React's "adjust state when a prop changes" pattern, no extra effect pass)
  const [synced, setSynced] = useState({ services, sel })
  if (synced.services !== services || synced.sel !== sel) {
    setSynced({ services, sel })
    setNodes((prev) => {
      const byId = new Map(prev.map((n) => [n.id, n]))
      return services.map((s) => {
        const p = byId.get(s.id)
        const selected = sel?.type === 'svc' && sel.id === s.id
        return p && p.data.svc === s && !!p.selected === selected ? p : toNode(s, selected, p)
      })
    })
  }

  const onNodesChange = useCallback(
    (changes: NodeChangeset<SvcNode>) => {
      setNodes((nds) => changes.applyTo(nds))
      const removed = new Set<string>()
      const nudged: { id: string; position: { x: number; y: number } }[] = []
      let picked: string | undefined
      for (const c of changes) {
        if (c.type === 'remove') removed.add(c.id)
        else if (c.type === 'select' && c.selected) picked = c.id
        // arrow-key nudges have no drag; drags are committed in onNodeDragStop
        else if (c.type === 'position' && c.position && c.dragging === undefined) nudged.push({ id: c.id, position: c.position })
      }
      if (removed.size) onRemove(removed)
      if (nudged.length) onCommit(nudged)
      if (picked) onPick(picked)
    },
    [onRemove, onCommit, onPick],
  )
  const onDragStop = useCallback((_: unknown, __: unknown, dragged: SvcNode[]) => onCommit(dragged.map((n) => ({ id: n.id, position: n.position }))), [onCommit])

  return (
    <BuilderContext.Provider value={ctx}>
      <EdgeMarkers />
      <ReactFlow<SvcNode, LinkEdge>
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodesChange={onNodesChange}
        onNodeDragStop={onDragStop}
        onEdgesChange={onEdgesChange}
        onConnect={onConnect}
        onPaneClick={onPaneClick}
        isValidConnection={isValidConnection}
        deleteKeyCode={['Backspace', 'Delete']}
        fitView
        fitViewOptions={{ padding: 0.2, maxZoom: 1 }}
        minZoom={0.2}
        forceColorMode={theme}
        attributionPosition="top-right"
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1.4} color="var(--bg-grid)" />
        <Controls showInteractive={false} position="bottom-right" />
      </ReactFlow>
    </BuilderContext.Provider>
  )
})

/** the target the user last worked on (Compose for everyone who used the builder before targets) */
function lastTarget(): TargetId {
  try {
    return localStorage.getItem(TARGET_STORE) === 'aws' ? 'aws' : 'compose'
  } catch {
    return 'compose'
  }
}

/** this target's saved design, or its starter */
function loadDesign(target: TargetId): Design {
  try {
    const raw = localStorage.getItem(TARGETS[target].storeKey)
    const d = raw ? migrateStored(JSON.parse(raw), target) : null
    if (d) return d
  } catch {
    /* storage unavailable or corrupt: start fresh */
  }
  return TARGETS[target].starter()
}

function saveDesign(d: Design) {
  try {
    localStorage.setItem(targetOf(d).storeKey, JSON.stringify(d))
    localStorage.setItem(TARGET_STORE, targetOf(d).id)
  } catch {
    /* ignore */
  }
}

export function Builder(props: Props) {
  return (
    <ReactFlowProvider>
      <BuilderInner {...props} />
    </ReactFlowProvider>
  )
}

function BuilderInner({ theme, onTheme, onExit, onSimulate, fromLink, onLinkEdit, onKeepLink }: Props) {
  const rf = useReactFlow<SvcNode, LinkEdge>()
  const [design, setDesign] = useState<Design>(() => fromLink ?? loadDesign(lastTarget()))
  const target = targetOf(design)
  const [sel, setSel] = useState<Sel>(null)
  const [tab, setTab] = useState<Tab>('inspect')
  const wrapper = useRef<HTMLDivElement>(null)

  // save in the background, at most every 400 ms (a design opened from a link stays out of storage until kept)
  const linked = !!fromLink
  useEffect(() => {
    if (linked) {
      onLinkEdit?.(design)
      return
    }
    const t = setTimeout(() => saveDesign(design), 400)
    return () => clearTimeout(t)
  }, [design, linked, onLinkEdit])

  // share link: the design (minus generated passwords) travels in the URL fragment
  const makeShareLink = useCallback(async () => linkFor(await encodeDesign(designForShare(design)), window.location.href), [design])

  // generated files and checks depend on content only, never on where cards sit on the canvas
  const contentKey = useMemo(() => JSON.stringify({ t: design.target, n: design.name, s: design.services.map(({ x: _x, y: _y, ...rest }) => rest), l: design.links, k: design.secrets }), [design])
  const gen = useMemo(() => targetOf(design).generate(design), [contentKey]) // eslint-disable-line react-hooks/exhaustive-deps
  const issues = useMemo(() => targetOf(design).validate(design, gen), [gen]) // eslint-disable-line react-hooks/exhaustive-deps
  const errors = issues.filter((i) => i.severity === 'error').length
  const warnings = issues.filter((i) => i.severity === 'warning').length

  // ---------- design mutations
  const update = useCallback((fn: (d: Design) => Design) => setDesign((d) => targetOf(d).prepare(fn(d))), [])
  const patchService = useCallback((id: string, patch: Partial<Service>) => update((d) => ({ ...d, services: d.services.map((s) => (s.id === id ? { ...s, ...patch } : s)) })), [update])
  const patchLink = useCallback((id: string, patch: Partial<Link>) => update((d) => ({ ...d, links: d.links.map((l) => (l.id === id ? { ...l, ...patch } : l)) })), [update])
  // ---------- delete with undo
  // latest design for stable callbacks (updated after each commit, before any event can read it)
  const designRef = useRef(design)
  useLayoutEffect(() => {
    designRef.current = design
  }, [design])
  /** what the last delete removed; undo puts only these back, so later edits survive */
  const [undo, setUndo] = useState<{ label: string; services: Service[]; links: Link[] } | null>(null)
  useEffect(() => {
    if (!undo) return
    const t = setTimeout(() => setUndo(null), 6000)
    return () => clearTimeout(t)
  }, [undo])
  const restore = useCallback(() => {
    if (!undo) return
    setUndo(null)
    update((d) => {
      const ids = new Set(d.services.map((s) => s.id))
      const services = [...d.services, ...undo.services.filter((s) => !ids.has(s.id))]
      const alive = new Set(services.map((s) => s.id))
      const links = [...d.links]
      for (const l of undo.links)
        if (alive.has(l.from) && alive.has(l.to) && !links.some((x) => x.id === l.id || (x.from === l.from && x.to === l.to))) links.push(l)
      return { ...d, services, links }
    })
  }, [undo, update])

  const removeServices = useCallback(
    (ids: Set<string>) => {
      const before = designRef.current
      const names = before.services.filter((x) => ids.has(x.id)).map((x) => x.name)
      if (!names.length) return
      setUndo({ label: `Deleted ${names.join(', ')}`, services: before.services.filter((x) => ids.has(x.id)), links: before.links.filter((l) => ids.has(l.from) || ids.has(l.to)) })
      update((d) => ({ ...d, services: d.services.filter((x) => !ids.has(x.id)), links: d.links.filter((l) => !ids.has(l.from) && !ids.has(l.to)) }))
      // deselect if the selected card, or a connection attached to it, was deleted
      const gone = (cur: Sel) =>
        !!cur && (cur.type === 'svc' ? ids.has(cur.id) : before.links.some((l) => l.id === cur.id && (ids.has(l.from) || ids.has(l.to))))
      setSel((cur) => (gone(cur) ? null : cur))
    },
    [update],
  )
  const removeLinks = useCallback(
    (ids: Set<string>) => {
      const before = designRef.current
      const gone = before.links.filter((l) => ids.has(l.id))
      if (!gone.length) return
      const name = (id: string) => before.services.find((x) => x.id === id)?.name ?? '?'
      setUndo({ label: gone.length === 1 ? `Removed ${name(gone[0].from)} → ${name(gone[0].to)}` : `Removed ${gone.length} connections`, services: [], links: gone })
      update((d) => ({ ...d, links: d.links.filter((l) => !ids.has(l.id)) }))
      setSel((cur) => (cur?.type === 'link' && ids.has(cur.id) ? null : cur))
    },
    [update],
  )
  const deleteService = useCallback((id: string) => removeServices(new Set([id])), [removeServices])
  const deleteLink = useCallback((id: string) => removeLinks(new Set([id])), [removeLinks])
  const removeSel = useCallback(() => {
    if (!sel) return
    if (sel.type === 'svc') deleteService(sel.id)
    else deleteLink(sel.id)
  }, [sel, deleteService, deleteLink])

  // Ctrl/Cmd+Z restores the last delete
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName
      if (undo && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && tag !== 'INPUT' && tag !== 'TEXTAREA') {
        e.preventDefault()
        restore()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [undo, restore])

  const addService = useCallback(
    (templateId: string, pos?: { x: number; y: number }) => {
      let p = pos
      if (!p) {
        const box = wrapper.current?.getBoundingClientRect()
        p = rf.screenToFlowPosition({ x: (box?.left ?? 0) + (box?.width ?? 800) / 2, y: (box?.top ?? 0) + (box?.height ?? 600) / 2 })
      }
      const s = target.newService(templateId, design.services, p.x - 115, p.y - 36)
      update((d) => ({ ...d, services: [...d.services, s] }))
      setSel({ type: 'svc', id: s.id })
      setTab('inspect')
    },
    [design.services, rf, update, target],
  )

  // each target keeps its own design: save this one now, open the other
  const switchTarget = useCallback(
    (to: TargetId) => {
      if (linked || targetOf(designRef.current).id === to) return
      saveDesign(designRef.current)
      setDesign(loadDesign(to))
      setSel(null)
      setUndo(null)
      setTab((t) => (t === 'load' ? 'inspect' : t))
      setTimeout(() => rf.fitView({ padding: 0.2, duration: motionMs(400) }), 60)
    },
    [linked, rf],
  )


  const commitPositions = useCallback(
    (moved: { id: string; position: { x: number; y: number } }[]) => {
      if (!moved.length) return
      const pos = new Map(moved.map((m) => [m.id, m.position]))
      setDesign((d) => ({ ...d, services: d.services.map((s) => (pos.has(s.id) ? { ...s, x: pos.get(s.id)!.x, y: pos.get(s.id)!.y } : s)) }))
    },
    [],
  )
  // stable callbacks so the memoised canvas does not re-render with the rest of the page
  const pickService = useCallback((id: string) => setSel((cur) => (cur?.type === 'svc' && cur.id === id ? cur : { type: 'svc', id })), [])
  const clearSel = useCallback(() => setSel(null), [])
  const isValidConnection = useCallback(
    (c: { source: string | null; target: string | null }) => c.source !== c.target && !design.links.some((l) => l.from === c.source && l.to === c.target),
    [design.links],
  )

  const edges: LinkEdge[] = useMemo(
    () => design.links.map((l) => ({ id: l.id, source: l.from, target: l.to, type: 'link', data: { link: l }, selected: sel?.type === 'link' && sel.id === l.id })),
    [design.links, sel],
  )


  const onEdgesChange = useCallback(
    (changes: EdgeChangeset<LinkEdge>) => {
      const next = changes.applyTo(edges)
      if (next.length !== edges.length) {
        const keep = new Set(next.map((e) => e.id))
        removeLinks(new Set(edges.filter((e) => !keep.has(e.id)).map((e) => e.id)))
      }
      const picked = next.find((e) => e.selected)
      if (picked && !(sel?.type === 'link' && sel.id === picked.id)) setSel({ type: 'link', id: picked.id })
    },
    [edges, removeLinks, sel],
  )

  const onConnect = useCallback(
    (c: Connection) => {
      const design = designRef.current
      if (!c.source || !c.target || c.source === c.target) return
      if (design.links.some((l) => l.from === c.source && l.to === c.target)) return
      const callee = design.services.find((s) => s.id === c.target)
      const link: Link = { id: uid(), from: c.source, to: c.target, waitHealthy: !!callee?.healthcheck, calls: 1 }
      update((d) => ({ ...d, links: [...d.links, link] }))
      setSel({ type: 'link', id: link.id })
      setTab('inspect')
    },
    [update],
  )

  // ---------- load test
  const [cfg, setCfg] = useState<LoadConfig>(() => ({ entryId: '', pattern: 'ramp', peakRps: 1000, durationS: 120, timeoutMs: 5000, sloMs: 300 }))
  const effectiveCfg = useMemo(() => ({ ...cfg, entryId: design.services.some((s) => s.id === cfg.entryId) ? cfg.entryId : defaultEntryId(design) }), [cfg, design])
  // a result belongs to the design content it was computed for: it goes stale when that changes (moving cards does not count)
  const [lastRun, setRun] = useState<{ key: string; result: LoadResult } | null>(null)
  const result = lastRun?.key === contentKey ? lastRun.result : null
  const [frame, setFrame] = useState(0)
  const [playRequested, setPlaying] = useState(false)
  const playing = playRequested && !!result && frame < result.ticks.length - 1

  const run = useCallback(
    (c: LoadConfig) => {
      if (!c.entryId) return
      setRun({ key: contentKey, result: runLoadTest(design, c) })
      setFrame(0)
      setPlaying(true)
      setTab('load')
      setSel(null)
    },
    [design, contentKey],
  )

  useEffect(() => {
    if (!playing || !result) return
    const t = setTimeout(() => setFrame((f) => Math.min(result.ticks.length - 1, f + Math.max(1, Math.round(result.ticks.length / 140)))), 50)
    return () => clearTimeout(t)
  }, [playing, frame, result])

  const findMax = () => {
    const c = effectiveCfg
    const cap = findCapacity(design, c.entryId, c.sloMs, c.timeoutMs)
    if (!cap.saturationRps) return
    // ramp past the saturation point so the break is visible
    const next = { ...c, pattern: 'ramp' as const, peakRps: Math.max(10, Math.round(cap.saturationRps * 1.3)) }
    setCfg(next)
    run(next)
  }

  const live = useMemo(() => {
    if (!result || (!playing && !result)) return null
    return result.ticks[Math.min(frame, result.ticks.length - 1)]?.svc ?? null
  }, [result, frame, playing])
  const linkRps = useMemo(() => {
    if (!live) return null
    const m = new Map<string, number>()
    for (const l of design.links) {
      const from = design.services.find((s) => s.id === l.from)
      const served = live[l.from]?.served ?? 0
      if (!from || !live[l.to]) continue
      const isProxy = templateById(from.template).role === 'proxy'
      const total = design.links.filter((x) => x.from === l.from).reduce((a, x) => a + x.calls, 0)
      m.set(l.id, served * (isProxy ? (total ? l.calls / total : 0) : l.calls))
    }
    return m
  }, [live, design])

  // keyed on content, so dropping a card after a drag does not rebuild ctx (and re-render every card)
  const proxyKey = (target.id === 'compose' ? design.services : [])
    .filter((s) => templateById(s.template).role === 'proxy')
    .map((s) => s.id)
    .join(',')
  const proxyIds = useMemo(() => new Set(proxyKey ? proxyKey.split(',') : []), [proxyKey])
  const ctx = useMemo(() => {
    const sev = new Map<string, Severity>()
    const rank = { error: 0, warning: 1, info: 2 }
    for (const i of issues) if (i.serviceId && (!sev.has(i.serviceId) || rank[i.severity] < rank[sev.get(i.serviceId)!])) sev.set(i.serviceId, i.severity)
    return { issues: sev, live: tab === 'load' ? live : null, linkRps: tab === 'load' ? linkRps : null, proxyIds, onDeleteService: deleteService, onDeleteLink: deleteLink }
  }, [issues, live, linkRps, tab, proxyIds, deleteService, deleteLink])

  const select = (s: Sel) => {
    setSel(s)
    setTab('inspect')
    if (s?.type === 'svc') {
      const n = rf.getNode(s.id)
      if (n) rf.fitView({ nodes: [{ id: s.id }], duration: motionMs(500), maxZoom: 1.2, padding: 0.6 })
    }
  }


  return (
    <div className="ws builder">
      <header className="topbar">
        <button className="brand" onClick={onExit} title="Back to start">
          <Logo />
          <span>InfraLens</span>
        </button>
        <div className="topbar-project">
          <div className="seg btarget" role="group" aria-label="What to generate">
            {Object.values(TARGETS).map((t) => (
              <button
                key={t.id}
                className={t.id === target.id ? 'on' : ''}
                aria-pressed={t.id === target.id}
                disabled={linked && t.id !== target.id}
                onClick={() => switchTarget(t.id)}
                title={linked && t.id !== target.id ? 'Keep the shared design first to switch targets' : `Generate ${t.label}. Each target keeps its own design.`}
              >
                {t.label}
              </button>
            ))}
          </div>
          <input className="input bname mono" value={design.name} onChange={(e) => setDesign((d) => ({ ...d, name: e.target.value }))} aria-label="Project name" />
          {linked ? (
            <>
              <span className="chip" title="Opened from a share link. Edits are not saved in this browser until you keep the design.">
                Shared link · not saved
              </span>
              <button className="btn ghost" onClick={onKeepLink} title="Save this design in this browser (replaces the builder design saved here)">
                Keep
              </button>
            </>
          ) : null}
        </div>
        <div className="topbar-center">
          <button className={`bstatus ${errors ? 'error' : warnings ? 'warning' : 'ok'}`} onClick={() => setTab('problems')} title="Validation">
            {errors ? <CircleAlert size={14} /> : warnings ? <AlertTriangle size={14} /> : <ListChecks size={14} />}
            {errors ? `${errors} error${errors > 1 ? 's' : ''}` : warnings ? `Valid · ${warnings} warning${warnings > 1 ? 's' : ''}` : 'Valid'}
          </button>
        </div>
        <div className="topbar-right">
          {target.loadTest ? (
            <button className="btn" onClick={() => setTab('load')} title="Simulated load and throughput test">
              <Gauge size={14} /> Load test
            </button>
          ) : null}
          <button className="btn primary" onClick={() => onSimulate(gen.files, design.name)} disabled={!design.services.length} title={target.simulateTitle}>
            <PlayCircle size={14} /> {target.simulateLabel}
          </button>
          <ShareButton makeLink={makeShareLink} what="design" />
          <button className="btn icon" onClick={() => downloadZip(gen.files, design.name)} title={target.downloadTitle}>
            <Download size={15} />
          </button>
          <button className="btn icon" onClick={onTheme} title="Toggle theme">
            {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
          </button>
        </div>
      </header>

      <div className="ws-body">
        <aside className="sidebar bpalette">
          <div className="bpalette-head">
            Components <span className="muted">drag onto the canvas</span>
          </div>
          <div className="sidebar-scroll" key={target.id}>
            {target.groups.map((g) => (
              <div key={g} className="bpal-group">
                <div className="bpal-title">{g}</div>
                {target.palette.filter((t) => t.group === g).map((t) => (
                  <div
                    key={t.id}
                    className="bpal-item"
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData(DRAG_TYPE, t.id)
                      e.dataTransfer.effectAllowed = 'copy'
                    }}
                    onDoubleClick={() => addService(t.id)}
                    title={`${t.description}\nDrag onto the canvas (or double-click to add).`}
                  >
                    <span className="bpal-icon" style={{ color: CATEGORIES[t.category].color }}>
                      <Icon name={t.icon} size={15} />
                    </span>
                    <span className="bpal-label">{t.label}</span>
                  </div>
                ))}
              </div>
            ))}
            <div className="bpal-group">
              <div className="bpal-title">Start from</div>
              <button
                className="bpal-item"
                onClick={() => {
                  if (!design.services.length || confirm('Replace the canvas with the starter template?')) {
                    setDesign(target.starter())
                    setSel(null)
                    setUndo(null)
                    setTimeout(() => rf.fitView({ padding: 0.2, duration: motionMs(400) }), 60)
                  }
                }}
              >
                <span className="bpal-icon">
                  <LayoutTemplate size={15} />
                </span>
                <span className="bpal-label">{target.starterLabel}</span>
              </button>
              <button
                className="bpal-item"
                onClick={() => {
                  if (confirm('Remove everything from the canvas?')) {
                    setDesign((d) => ({ ...d, services: [], links: [] }))
                    setSel(null)
                    setUndo(null)
                  }
                }}
              >
                <span className="bpal-icon">
                  <Eraser size={15} />
                </span>
                <span className="bpal-label">Empty canvas</span>
              </button>
            </div>
          </div>
        </aside>

        <main
          className="canvas"
          ref={wrapper}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes(DRAG_TYPE)) {
              e.preventDefault()
              e.dataTransfer.dropEffect = 'copy'
            }
          }}
          onDrop={(e) => {
            const id = e.dataTransfer.getData(DRAG_TYPE)
            if (!id) return
            e.preventDefault()
            addService(id, rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }))
          }}
        >
          <Canvas
            services={design.services}
            sel={sel}
            edges={edges}
            ctx={ctx}
            theme={theme}
            onPick={pickService}
            onRemove={removeServices}
            onCommit={commitPositions}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            isValidConnection={isValidConnection}
            onPaneClick={clearSel}
          />
          {undo ? (
            <div className="bundo" role="status">
              <span>{undo.label}</span>
              <button className="btn" onClick={restore}>
                <Undo2 size={14} /> Undo
              </button>
              <span className="kbd">{navigator.platform.includes('Mac') ? '⌘Z' : 'Ctrl+Z'}</span>
            </div>
          ) : null}
          {!design.services.length ? (
            <div className="bempty">
              <SlidersHorizontal size={22} />
              <p>Drag components here from the left, then connect them by dragging from one card's right edge to another.</p>
            </div>
          ) : null}
          {tab === 'load' && result ? (
            <div className="canvas-hint">
              <b>Load test</b>: {Math.round(result.ticks[Math.min(frame, result.ticks.length - 1)].offered).toLocaleString()} req/s offered at {result.ticks[Math.min(frame, result.ticks.length - 1)].t}s
              {playing ? '' : ' (finished)'}
            </div>
          ) : null}
        </main>

        <aside className="details bpanel">
          <div className="seg btabs">
            <button className={tab === 'inspect' ? 'on' : ''} onClick={() => setTab('inspect')}>
              <SlidersHorizontal size={13} /> Edit
            </button>
            <button className={tab === 'files' ? 'on' : ''} onClick={() => setTab('files')}>
              <FileCode size={13} /> Files
            </button>
            <button className={tab === 'problems' ? 'on' : ''} onClick={() => setTab('problems')}>
              <ListChecks size={13} /> Problems
              {errors + warnings ? <span className={`chip ${errors ? 'err' : 'warn'}`}>{errors + warnings}</span> : null}
            </button>
            <button className={tab === 'load' ? 'on' : ''} onClick={() => setTab('load')}>
              <Gauge size={13} /> Load
            </button>
          </div>
          {tab === 'inspect' ? (
            target.id === 'aws' ? (
              <AwsInspector
                design={design}
                sel={sel}
                issues={issues}
                onService={patchService}
                onLink={patchLink}
                onDelete={removeSel}
                onRename={(name) => setDesign((d) => ({ ...d, name }))}
                onSelect={select}
              />
            ) : (
            <Inspector
              design={design}
              sel={sel}
              issues={issues}
              onService={patchService}
              onLink={patchLink}
              onDelete={removeSel}
              onRename={(name) => setDesign((d) => ({ ...d, name }))}
              onSelect={select}
            />
            )
          ) : tab === 'files' ? (
            <FilesPanel key={target.id} files={gen.files} projectName={design.name} hint={target.filesHint} />
          ) : tab === 'problems' ? (
            <ProblemsPanel issues={issues} design={design} onSelect={select} failVerdict={target.failVerdict} />
          ) : !target.loadTest ? (
            <div className="bpanel-body bnoload">
              <p>
                <b>No load test for {target.label}.</b>
              </p>
              <p>
                The load test models containers on one Docker host from their requests per second. On AWS, throughput depends on instance and task sizes, auto scaling, managed-service limits and account quotas, which a
                model in the browser can't estimate honestly, so InfraLens doesn't show numbers for it.
              </p>
              <p className="muted">Switch to Docker Compose to model a stack, or load test the deployed app (for example with k6) after it is applied.</p>
            </div>
          ) : (
            <LoadPanel
              design={design}
              files={gen.files}
              cfg={effectiveCfg}
              onCfg={(p) => setCfg((c) => ({ ...c, ...p, entryId: p.entryId ?? effectiveCfg.entryId }))}
              result={result}
              frame={frame}
              playing={playing}
              onRun={() => run(effectiveCfg)}
              onStop={() => {
                setPlaying(false)
                if (result) setFrame(result.ticks.length - 1)
              }}
              onFindMax={findMax}
              onPick={(id) => select({ type: 'svc', id })}
            />
          )}
        </aside>
      </div>
    </div>
  )
}
