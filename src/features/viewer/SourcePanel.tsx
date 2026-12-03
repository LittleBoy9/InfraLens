import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { FileCode, X } from 'lucide-react'
import { nodeLabel, type Project } from '../../core/model/build'
import { buildLineMap, segmentAt, segmentFrom, splitLines, visibleRange, type LineSegment } from '../../core/model/sourceMap'
import { highlightLine, type Lang, type Tok } from '../../components/highlight'
import { maskLine } from '../../core/model/mask'

interface Props {
  project: Project
  file: string
  selected: string | null
  visibleIds: Set<string>
  /** select a node and bring it into view on the canvas */
  onPick: (id: string) => void
  /** emphasise a node on the canvas (null = stop) */
  onHover: (id: string | null) => void
  onOpenFile: (path: string) => void
  onClose: () => void
}

/** fixed row height: the list is virtualised, so it must match `.src-line` in app.css */
const ROW_H = 20
const HEIGHT_KEY = 'infralens-code-height'
const MIN_H = 140

// Tokenised lazily, per rendered row, so a 5k-line file only pays for what is on screen.
// Keyed by the (memoised) lines array, so a new file or new content gets a fresh cache.
const TOKENS = new WeakMap<string[], { lang: Lang; rows: Map<number, Tok[]> }>()
function tokensOf(lines: string[], lang: Lang, i: number): Tok[] {
  let c = TOKENS.get(lines)
  if (!c || c.lang !== lang) TOKENS.set(lines, (c = { lang, rows: new Map() }))
  let t = c.rows.get(i)
  if (!t) c.rows.set(i, (t = highlightLine(lines[i], lang)))
  return t
}

function readHeight() {
  try {
    const v = Number(localStorage.getItem(HEIGHT_KEY))
    return Number.isFinite(v) && v >= MIN_H ? v : 300
  } catch {
    return 300
  }
}

/**
 * Whole-file code panel under the canvas. Lines that belong to a node are hoverable
 * (highlights it on the canvas) and clickable (selects it); a gutter bar marks each
 * block. Keyboard: ↑/↓ (or j/k) move between blocks, Enter selects, Esc closes.
 */
export function SourcePanel(props: Props) {
  const { project, file, onOpenFile, onClose } = props
  const [height, setHeight] = useState(readHeight)
  const panelRef = useRef<HTMLElement>(null)

  // keep the chosen height for next time (per-viewer convenience)
  useEffect(() => {
    const t = setTimeout(() => {
      try {
        localStorage.setItem(HEIGHT_KEY, String(Math.round(height)))
      } catch {
        /* storage blocked: fine */
      }
    }, 300)
    return () => clearTimeout(t)
  }, [height])

  // closing with Esc while focus is inside would drop focus on <body>: give it back
  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null
    return () => {
      const now = document.activeElement
      if (prev?.isConnected && (!now || now === document.body)) prev.focus()
    }
  }, [])

  const maxH = () => {
    const col = panelRef.current?.parentElement?.getBoundingClientRect().height ?? 800
    return Math.max(MIN_H, col - 160)
  }
  const onResizeStart = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    const startY = e.clientY
    const startH = height
    const el = e.currentTarget
    el.setPointerCapture(e.pointerId)
    const move = (ev: PointerEvent) => setHeight(Math.min(maxH(), Math.max(MIN_H, startH + startY - ev.clientY)))
    const up = () => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', up)
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', up)
  }
  const onResizeKey = (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 80 : 24
    if (e.key === 'ArrowUp') setHeight((h) => Math.min(maxH(), h + step))
    else if (e.key === 'ArrowDown') setHeight((h) => Math.max(MIN_H, h - step))
    else return
    e.preventDefault()
  }

  const src = project.files.find((f) => f.path === file)
  if (!src) return null

  return (
    <section ref={panelRef} className="srcpanel" style={{ height }} aria-label={`Source code of ${file}`}>
      <div
        className="srcpanel-resize"
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize code panel"
        aria-valuenow={Math.round(height)}
        aria-valuemin={MIN_H}
        tabIndex={0}
        onPointerDown={onResizeStart}
        onKeyDown={onResizeKey}
      />
      <header className="srcpanel-head">
        <FileCode size={14} aria-hidden />
        {project.files.length > 1 ? (
          <select className="input srcpanel-file mono" value={file} onChange={(e) => onOpenFile(e.target.value)} aria-label="File">
            {project.files.map((f) => (
              <option key={f.path} value={f.path}>
                {f.path}
              </option>
            ))}
          </select>
        ) : (
          <span className="srcpanel-file mono">{file}</span>
        )}
        <span className="srcpanel-hint">
          <kbd className="kbd">↑</kbd>
          <kbd className="kbd">↓</kbd> blocks · <kbd className="kbd">Enter</kbd> select · <kbd className="kbd">Esc</kbd> close
        </span>
        <button className="btn ghost icon" onClick={onClose} aria-label="Close code panel" title="Close (Esc)">
          <X size={15} />
        </button>
      </header>
      {project.rendered.get(file) ? <p className="srcpanel-rendered">{project.rendered.get(file)!.note}</p> : null}
      {project.renderInputs.has(file) ? (
        <p className="srcpanel-rendered">
          Input of a {project.renderInputs.get(file) === 'helm' ? 'Helm chart' : 'Kustomize build'}: the diagram shows the rendered result, not this file on
          its own.
        </p>
      ) : null}
      {isPlanFile(project, file) ? (
        <p className="srcpanel-note">
          Plan JSON isn't shown here: it holds raw values, secrets included, often on one line. Select a resource to see its masked before → after
          changes.
        </p>
      ) : (
        <SourceBody key={file} {...props} content={src.content} />
      )}
    </section>
  )
}

/** `tofu show -json` output: never echoed (raw secret values) — same rule as the details panel */
function isPlanFile(project: Project, file: string) {
  for (const n of project.nodes.values()) if (n.file === file && n.format === 'tfplan') return true
  return false
}

function SourceBody({ project, file, content, selected, visibleIds, onPick, onHover }: Props & { content: string }) {
  // lines a node marks as secret (e.g. Kubernetes Secret data) are masked, as in the details panel
  const lines = useMemo(() => {
    const hide = new Set<number>()
    for (const n of project.nodes.values()) if (n.file === file) for (const l of n.maskLines ?? []) hide.add(l)
    const raw = splitLines(content)
    return hide.size ? raw.map((l, i) => (hide.has(i + 1) ? maskLine(l) : l)) : raw
  }, [content, project, file])
  const lang = project.langOf(file)
  const map = useMemo(() => buildLineMap(project, file, lines.length, visibleIds), [project, file, lines, visibleIds])
  const widthCh = useMemo(() => lines.reduce((m, l) => Math.max(m, l.length), 0), [lines])
  const digits = String(lines.length).length

  const scrollRef = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewH, setViewH] = useState(300)
  const [hover, setHover] = useState<string | null>(null)
  /** keyboard cursor: index into map.segments */
  const [cursor, setCursor] = useState(-1)
  const [announce, setAnnounce] = useState('')
  const canvasHover = useRef<string | null>(null)

  const emitHover = useCallback(
    (id: string | null) => {
      if (canvasHover.current === id) return
      canvasHover.current = id
      onHover(id)
    },
    [onHover],
  )
  // never leave a node emphasised on the canvas after this body goes away
  useEffect(() => () => onHover(null), [onHover])

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    setViewH(el.clientHeight)
    const ro = new ResizeObserver(() => setViewH(el.clientHeight))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  /** scroll so lines a..b are visible (no-op when they already are) */
  const reveal = useCallback((a: number, b: number) => {
    const el = scrollRef.current
    if (!el) return
    const top = (a - 1) * ROW_H
    const bottom = b * ROW_H
    if (top >= el.scrollTop && bottom <= el.scrollTop + el.clientHeight) return
    if (top >= el.scrollTop && top < el.scrollTop + el.clientHeight && bottom - top > el.clientHeight) return
    el.scrollTop = Math.max(0, bottom - top < el.clientHeight * 0.7 ? top - el.clientHeight * 0.25 : top - ROW_H * 2)
    setScrollTop(el.scrollTop)
  }, [setScrollTop])

  // the selected node's own lines (it may be shadowed by an inner block in the line map)
  const selNode = selected ? project.nodes.get(selected) : undefined
  const sel = selNode && selNode.file === file ? { a: selNode.line, b: Math.max(selNode.line, selNode.endLine) } : null
  const selA = sel?.a ?? 0
  const selB = sel?.b ?? 0
  useLayoutEffect(() => {
    if (selA) reveal(selA, selB)
  }, [selA, selB, reveal])

  const ownerAt = (target: EventTarget | null) => {
    const row = target instanceof Element ? target.closest<HTMLElement>('[data-ln]') : null
    return row ? (map.owner[Number(row.dataset.ln)] ?? null) : null
  }

  const describe = (s: LineSegment) => `${nodeLabel(project, s.id)}, line${s.start === s.end ? ` ${s.start}` : `s ${s.start} to ${s.end}`}`

  const moveCursor = (i: number) => {
    const s = map.segments[i]
    if (!s) return
    setCursor(i)
    reveal(s.start, s.end)
    emitHover(s.id)
    setAnnounce(describe(s))
  }

  const firstVisibleLine = () => Math.floor((scrollRef.current?.scrollTop ?? 0) / ROW_H) + 1

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return
    const segs = map.segments
    if (!segs.length) return
    const cur = cursor >= 0 && cursor < segs.length ? cursor : -1
    if (e.key === 'ArrowDown' || e.key === 'j') moveCursor(cur < 0 ? Math.min(segs.length - 1, segmentFrom(segs, firstVisibleLine())) : Math.min(segs.length - 1, cur + 1))
    else if (e.key === 'ArrowUp' || e.key === 'k') moveCursor(cur < 0 ? Math.max(0, segmentFrom(segs, firstVisibleLine()) - 1) : Math.max(0, cur - 1))
    else if (e.key === 'Home') moveCursor(0)
    else if (e.key === 'End') moveCursor(segs.length - 1)
    else if ((e.key === 'Enter' || e.key === ' ') && cur >= 0) {
      onPick(segs[cur].id)
      // Space would otherwise also toggle the simulation (window shortcut)
      e.stopPropagation()
    } else return
    e.preventDefault()
  }

  const onFocus = () => {
    // start on the selected block when it is here (the selection may have moved on the
    // canvas since the cursor was last used), else keep the cursor or take the first block in view
    const at = sel ? segmentAt(map.segments, sel.a) : -1
    if (at >= 0 && map.segments[cursor]?.id !== selected) setCursor(at)
    else if (cursor < 0 || cursor >= map.segments.length) setCursor(Math.min(map.segments.length - 1, segmentFrom(map.segments, firstVisibleLine())))
  }

  const { start, end } = visibleRange(scrollTop, viewH, ROW_H, lines.length)
  const curSeg = cursor >= 0 ? map.segments[cursor] : undefined
  const rows = []
  for (let i = start; i < end; i++) {
    const ln = i + 1
    const id = map.owner[ln]
    let cls = 'src-line'
    if (id) {
      cls += ' own'
      if (map.owner[ln - 1] !== id) cls += ' seg-start'
      if (map.owner[ln + 1] !== id) cls += ' seg-end'
      if (id === hover) cls += ' hov'
    }
    if (sel && ln >= sel.a && ln <= sel.b) cls += ' sel'
    if (curSeg && ln >= curSeg.start && ln <= curSeg.end) cls += ' cur'
    const t = tokensOf(lines, lang, i)
    rows.push(
      <div key={ln} className={cls} data-ln={ln} title={id && map.owner[ln - 1] !== id ? `${nodeLabel(project, id)}: click to select` : undefined}>
        <span className="src-gut" aria-hidden />
        <span className="src-ln">{ln}</span>
        <span className="code-src">
          {t.map((k, j) => (
            <span key={j} className={k.c || undefined}>
              {k.t}
            </span>
          ))}
          {t.length === 0 ? ' ' : null}
        </span>
      </div>,
    )
  }

  return (
    <>
      <div
        ref={scrollRef}
        className="srcpanel-scroll code"
        tabIndex={0}
        role="group"
        aria-label={`${file}, ${lines.length} lines, ${map.segments.length} blocks. Arrow keys move between blocks, Enter selects the block on the diagram.`}
        style={{ '--ln-w': `${digits + 2}ch` } as React.CSSProperties}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        onMouseMove={(e) => {
          const id = ownerAt(e.target)
          if (id !== hover) setHover(id)
          emitHover(id)
        }}
        onMouseLeave={() => {
          setHover(null)
          emitHover(null)
        }}
        onClick={(e) => {
          // dragging to select text is not a click on the block
          if (!window.getSelection()?.isCollapsed) return
          const id = ownerAt(e.target)
          if (!id) return
          const ln = Number((e.target as Element).closest<HTMLElement>('[data-ln]')?.dataset.ln)
          setCursor(segmentAt(map.segments, ln))
          onPick(id)
        }}
        onKeyDown={onKeyDown}
        onFocus={onFocus}
        onBlur={() => {
          if (!hover) emitHover(null)
        }}
      >
        <div className="srcpanel-inner" style={{ height: lines.length * ROW_H, minWidth: `calc(${widthCh}ch + var(--ln-w) + 40px)` }}>
          <div className="srcpanel-rows" style={{ transform: `translateY(${start * ROW_H}px)` }}>
            {rows}
          </div>
        </div>
      </div>
      <div className="sr-only" aria-live="polite">
        {announce}
      </div>
    </>
  )
}
