import { useEffect, useRef, useState } from 'react'
import { FileArchive, FolderOpen, GitCompare, Upload, X } from 'lucide-react'
import type { SourceFile } from '../../../core/model/build'
import { readDataTransfer, readFileList } from '../../../lib/files'
import type { CompareInput, Side } from './useCompare'

interface Props {
  /** name of the project that is open now */
  currentName: string
  onCancel: () => void
  onCompare: (input: CompareInput) => void
}

/** Asks for the other version of the project (files, folder or .zip) and which side it is. */
export function CompareDialog({ currentName, onCancel, onCompare }: Props) {
  const [uploaded, setUploaded] = useState<Side>('after')
  const [busy, setBusy] = useState(false)
  const [drag, setDrag] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const dirInput = useRef<HTMLInputElement>(null)
  const first = useRef<HTMLButtonElement>(null)

  useEffect(() => first.current?.focus(), [])

  const handle = async (read: Promise<SourceFile[]>, name: string) => {
    setBusy(true)
    setError(null)
    try {
      const files = await read
      if (!files.length) {
        setError('No Terraform, Compose or Dockerfile files found in that selection.')
        return
      }
      onCompare({ files, name, uploaded })
    } catch (e) {
      setError(`Could not read the files: ${(e as Error)?.message ?? String(e)}`)
    } finally {
      setBusy(false)
    }
  }

  const other = uploaded === 'after' ? 'before' : 'after'

  return (
    <div className="cmp-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div
        className="cmp-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cmp-title"
        onKeyDown={(e) => {
          // keep the workspace shortcuts (E, D, F, Space) out of the dialog
          e.stopPropagation()
          if (e.key === 'Escape') onCancel()
        }}
      >
        <div className="cmp-head">
          <GitCompare size={18} />
          <h3 id="cmp-title">Compare with another version</h3>
          <button className="btn ghost icon" onClick={onCancel} aria-label="Close">
            <X size={16} />
          </button>
        </div>
        <p className="muted">
          Add another version of <b className="mono">{currentName}</b> (for example the branch of a pull request) to see what was added, removed or changed.
          Files are read in your browser; nothing is uploaded.
        </p>

        <fieldset className="cmp-sides">
          <legend>The version you add is the…</legend>
          <label className={uploaded === 'after' ? 'on' : ''}>
            <input type="radio" name="cmp-side" checked={uploaded === 'after'} onChange={() => setUploaded('after')} />
            <span>
              <b>After</b>: the new or proposed version
              <em>like a plan: what you have open now is the starting point</em>
            </span>
          </label>
          <label className={uploaded === 'before' ? 'on' : ''}>
            <input type="radio" name="cmp-side" checked={uploaded === 'before'} onChange={() => setUploaded('before')} />
            <span>
              <b>Before</b>: the old version
              <em>you opened the new version first</em>
            </span>
          </label>
        </fieldset>
        <p className="cmp-note">
          <b className="mono">{currentName}</b> will be the <b>{other}</b>. You can swap sides later.
        </p>

        <div
          className={`cmp-drop ${drag ? 'drag' : ''}`}
          onDragOver={(e) => {
            e.preventDefault()
            setDrag(true)
          }}
          onDragLeave={() => setDrag(false)}
          onDrop={(e) => {
            e.preventDefault()
            setDrag(false)
            const entry = e.dataTransfer.items?.[0]?.webkitGetAsEntry?.()
            void handle(readDataTransfer(e.dataTransfer), entry?.name ?? e.dataTransfer.files[0]?.name ?? 'other version')
          }}
        >
          <Upload size={18} />
          <span>{busy ? 'Reading files…' : 'Drop files, a folder or a .zip here'}</span>
          <div className="cmp-actions">
            <button ref={first} className="btn" disabled={busy} onClick={() => fileInput.current?.click()}>
              <FileArchive size={15} /> Files or .zip
            </button>
            <button className="btn" disabled={busy} onClick={() => dirInput.current?.click()}>
              <FolderOpen size={15} /> Folder
            </button>
          </div>
          <input
            ref={fileInput}
            type="file"
            multiple
            accept=".tf,.tofu,.tfvars,.yml,.yaml,.tpl,.properties,.zip,.env,.dockerfile,Dockerfile,Containerfile,Kustomization"
            hidden
            data-testid="compare-files"
            onChange={(e) => {
              const fl = e.target.files
              if (fl?.length) void handle(readFileList(fl), fl.length === 1 ? fl[0].name : `${fl.length} files`)
            }}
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
              void handle(readFileList(fl), rel.split('/')[0] || 'folder')
            }}
          />
        </div>
        {error ? <div className="cmp-error" role="alert">{error}</div> : null}
      </div>
    </div>
  )
}
