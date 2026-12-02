import { useEffect, useId, useRef, useState } from 'react'
import { AlertTriangle, Check, Copy, Lock, Share2 } from 'lucide-react'
import { LONG_LINK_CHARS, MAX_LINK_CHARS } from '../lib/share'

interface Props {
  /** builds the full link; `withSecretFiles` = also put the files listed in `secretFiles` in it */
  makeLink: (withSecretFiles: boolean) => Promise<string>
  /** files left out of the link unless the user ticks the box (.env, .tfvars) */
  secretFiles?: string[]
  /** what the link carries, for the copy text: "code", "design" */
  what: string
}

type LinkState = { url: string } | { error: string } | null

/** Topbar "Share" button with a small popover: builds the link, copies it, shows its size. */
export function ShareButton({ makeLink, secretFiles = [], what }: Props) {
  const [open, setOpen] = useState(false)
  const [withSecrets, setWithSecrets] = useState(false)
  /** the last built link, tagged with the inputs it was built from (stale ones read as "building") */
  const [built, setBuilt] = useState<{ makeLink: Props['makeLink']; withSecrets: boolean; link: LinkState } | null>(null)
  /** clipboard outcome for one exact url */
  const [copyState, setCopyState] = useState<{ url: string; ok: boolean } | null>(null)
  const wrap = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  /** copy automatically once, right after the user opened the popover */
  const autoCopy = useRef(false)
  const titleId = useId()

  const copy = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url)
      setCopyState({ url, ok: true })
    } catch {
      setCopyState({ url, ok: false })
    }
  }

  // (re)build the link whenever the popover is open and its inputs change
  useEffect(() => {
    if (!open) return
    let live = true
    const done = (link: LinkState) => setBuilt({ makeLink, withSecrets, link })
    makeLink(withSecrets).then(
      (url) => {
        if (!live) return
        if (url.length > MAX_LINK_CHARS) {
          done({ error: `Too large for a link (${url.length.toLocaleString()} characters). Download the files instead.` })
          return
        }
        done({ url })
        if (autoCopy.current) {
          autoCopy.current = false
          void copy(url)
        }
      },
      () => live && done({ error: 'Could not build the link in this browser.' }),
    )
    return () => {
      live = false
    }
  }, [open, makeLink, withSecrets])

  // close on Escape or a click outside
  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      if (wrap.current && e.target instanceof Node && !wrap.current.contains(e.target)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      setOpen(false)
      button.current?.focus()
    }
    document.addEventListener('pointerdown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open])

  const link = built && built.makeLink === makeLink && built.withSecrets === withSecrets ? built.link : null
  const url = link && 'url' in link ? link.url : null
  const copied = url && copyState?.url === url ? (copyState.ok ? 'yes' : 'failed') : null
  const long = !!url && url.length > LONG_LINK_CHARS

  return (
    <div className="share" ref={wrap}>
      <button
        ref={button}
        className={`btn ${open ? 'on-toggle' : ''}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label="Share link"
        title={`Copy a link that contains this ${what}`}
        onClick={() => {
          autoCopy.current = !open
          setOpen((o) => !o)
        }}
      >
        {copied === 'yes' && open ? <Check size={14} /> : <Share2 size={14} />} <span>{copied === 'yes' && open ? 'Copied' : 'Share'}</span>
      </button>
      {open ? (
        <div className="share-pop" role="dialog" aria-labelledby={titleId}>
          <div className="share-title" id={titleId}>
            Share link
          </div>
          <p className="share-note">
            <Lock size={13} />
            <span>
              The {what} is inside the link itself (after the <span className="mono">#</span>), so no server ever receives it. Anyone with the link can read it.
            </span>
          </p>
          {secretFiles.length ? (
            <label className="share-opt">
              <input type="checkbox" checked={withSecrets} onChange={(e) => setWithSecrets(e.target.checked)} />
              <span>
                Include <span className="mono">{secretFiles.length > 3 ? `${secretFiles.length} files` : secretFiles.join(', ')}</span>
                <span className="muted"> (often hold passwords; left out by default)</span>
              </span>
            </label>
          ) : null}
          {link && 'error' in link ? (
            <p className="share-error" role="alert">
              <AlertTriangle size={13} /> {link.error}
            </p>
          ) : (
            <>
              <div className="share-row">
                <input
                  className="input mono"
                  readOnly
                  value={url ?? 'Building link…'}
                  aria-label="Share link"
                  onFocus={(e) => e.currentTarget.select()}
                />
                <button className="btn primary" disabled={!url} onClick={() => url && copy(url)}>
                  {copied === 'yes' ? <Check size={14} /> : <Copy size={14} />} {copied === 'yes' ? 'Copied' : 'Copy'}
                </button>
              </div>
              <div className="share-meta" aria-live="polite">
                {url ? `${url.length.toLocaleString()} characters` : ''}
                {copied === 'yes' ? ' · copied to the clipboard' : copied === 'failed' ? ' · select the link and copy it' : ''}
              </div>
              {long ? (
                <p className="share-warn">
                  <AlertTriangle size={13} />
                  <span>
                    <b>Long link.</b> Some chat apps and email clients cut links over {LONG_LINK_CHARS.toLocaleString()} characters. Copying still works.
                  </span>
                </p>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  )
}
