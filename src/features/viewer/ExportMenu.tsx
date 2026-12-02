import { useEffect, useId, useRef, useState } from 'react'
import { ClipboardCopy, Download, FileCode2, Image, Loader2, Network, Shapes } from 'lucide-react'
import { canCopyImage, type ExportAction } from './exportDiagram'

interface Props {
  /** performs the export; resolves to a confirmation, rejects with a user-facing message */
  onExport: (action: ExportAction) => Promise<string>
}

interface Item {
  action: ExportAction
  label: string
  hint: string
  icon: React.ReactNode
}

/** Export button + menu (WAI-ARIA menu button: arrows / Home / End move, Esc closes, Tab leaves). */
export function ExportMenu({ onExport }: Props) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null)
  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuId = useId()
  // where focus goes when the menu opens: first item (click / Enter / ↓) or last (↑)
  const focusOnOpen = useRef<'first' | 'last'>('first')

  const groups: { label: string; items: Item[] }[] = [
    {
      label: 'Image',
      items: [
        { action: 'png', label: 'PNG', hint: '.png', icon: <Image size={14} /> },
        { action: 'svg', label: 'SVG', hint: '.svg', icon: <Shapes size={14} /> },
        ...(canCopyImage() ? [{ action: 'copy-png', label: 'Copy PNG', hint: 'clipboard', icon: <ClipboardCopy size={14} /> } satisfies Item] : []),
      ],
    },
    {
      label: 'Diagram as code',
      items: [
        { action: 'mermaid', label: 'Mermaid', hint: '.mmd', icon: <FileCode2 size={14} /> },
        { action: 'copy-mermaid', label: 'Copy Mermaid', hint: 'clipboard', icon: <ClipboardCopy size={14} /> },
        { action: 'drawio', label: 'draw.io', hint: '.drawio', icon: <Network size={14} /> },
      ],
    },
  ]

  const items = () => [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])]

  useEffect(() => {
    if (!open) return
    const list = items()
    list[focusOnOpen.current === 'last' ? list.length - 1 : 0]?.focus()
    const onDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', onDown)
    return () => document.removeEventListener('pointerdown', onDown)
  }, [open])

  // confirmations fade on their own; errors stay a little longer
  useEffect(() => {
    if (!notice) return
    const t = setTimeout(() => setNotice(null), notice.error ? 6000 : 2500)
    return () => clearTimeout(t)
  }, [notice])

  const close = (refocus: boolean) => {
    setOpen(false)
    if (refocus) triggerRef.current?.focus()
  }

  const run = (action: ExportAction) => {
    close(true)
    setBusy(true)
    setNotice(null)
    // called synchronously from the click so clipboard writes keep the user gesture
    onExport(action)
      .then((text) => setNotice({ text, error: false }))
      .catch((err: unknown) => setNotice({ text: err instanceof Error ? err.message : String(err), error: true }))
      .finally(() => setBusy(false))
  }

  const onMenuKey = (e: React.KeyboardEvent) => {
    const list = items()
    const i = list.indexOf(document.activeElement as HTMLButtonElement)
    const go = (n: number) => list[(n + list.length) % list.length]?.focus()
    if (e.key === 'ArrowDown') go(i + 1)
    else if (e.key === 'ArrowUp') go(i - 1)
    else if (e.key === 'Home') go(0)
    else if (e.key === 'End') go(list.length - 1)
    else if (e.key === 'Escape') close(true)
    else if (e.key === 'Tab') {
      setOpen(false)
      return // let focus move on naturally
    } else if (e.key === 'Enter' || e.key === ' ') return // native button activation
    else {
      // keep single-letter viewer shortcuts (E / D / F, Space) from firing behind the menu
      e.stopPropagation()
      return
    }
    e.preventDefault()
    e.stopPropagation()
  }

  const onTriggerKey = (e: React.KeyboardEvent) => {
    if (!busy && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault()
      focusOnOpen.current = e.key === 'ArrowUp' ? 'last' : 'first'
      setOpen(true)
    }
  }

  return (
    <div className="export-menu" ref={wrapRef}>
      <button
        ref={triggerRef}
        className="btn icon"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-busy={busy}
        title="Export"
        aria-label="Export diagram"
        aria-disabled={busy}
        onClick={() => {
          if (busy) return // not `disabled`: focus must stay on the button while an export runs
          focusOnOpen.current = 'first'
          setOpen((o) => !o)
        }}
        onKeyDown={onTriggerKey}
      >
        {busy ? <Loader2 size={15} className="spin" /> : <Download size={15} />}
      </button>
      {open ? (
        <div className="export-pop" role="menu" id={menuId} aria-label="Export diagram" ref={menuRef} onKeyDown={onMenuKey}>
          {groups.map((g, gi) => (
            <div key={g.label} role="group" aria-label={g.label}>
              {gi > 0 ? <div className="export-sep" role="separator" /> : null}
              <div className="export-group" aria-hidden>
                {g.label}
              </div>
              {g.items.map((it) => (
                <button key={it.action} role="menuitem" tabIndex={-1} className="export-item" onClick={() => run(it.action)}>
                  {it.icon}
                  <span>{it.label}</span>
                  <span className="export-hint mono">{it.hint}</span>
                </button>
              ))}
            </div>
          ))}
        </div>
      ) : null}
      <div className={`export-notice ${notice ? 'show' : ''} ${notice?.error ? 'error' : ''}`} role="status" aria-live="polite">
        {notice?.text ?? ''}
      </div>
    </div>
  )
}
