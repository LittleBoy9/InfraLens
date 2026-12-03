import { useEffect, useRef, useState } from 'react'
import { CloudOff, FileArchive, FolderOpen, Upload, X } from 'lucide-react'
import type { SourceFile } from '../../../core/model/build'
import { expectedPath, KIND_TEXT, NO_DOWNLOAD_TEXT, placeProvided, type RemoteInclude } from '../../../core/adapters/composeRemote'
import { readDataTransfer, readFileList } from '../../../lib/files'

interface Props {
  include: RemoteInclude
  onCancel: () => void
  /** files already placed under the reference's virtual folder */
  onProvide: (files: SourceFile[]) => void
}

/** Lets the user add the file(s) a remote include points at; read locally, never fetched. */
export function ProvideRemoteDialog({ include, onCancel, onProvide }: Props) {
  const { ref } = include
  const [busy, setBusy] = useState(false)
  const [drag, setDrag] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const dirInput = useRef<HTMLInputElement>(null)
  const first = useRef<HTMLButtonElement>(null)

  useEffect(() => first.current?.focus(), [])

  const handle = async (read: Promise<SourceFile[]>) => {
    setBusy(true)
    setError(null)
    try {
      const placed = placeProvided(ref, await read)
      if (placed.ok) onProvide(placed.files)
      else setError(placed.error)
    } catch (e) {
      setError(`Could not read the files: ${(e as Error)?.message ?? String(e)}`)
    } finally {
      setBusy(false)
    }
  }

  const target = expectedPath(ref).slice(ref.root.length + 1)
  const repoFolder = ref.repo.split('/').pop() || ref.host

  return (
    <div className="cmp-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div
        className="cmp-dialog rmt-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rmt-title"
        onKeyDown={(e) => {
          // keep the workspace shortcuts (E, D, F, Space) out of the dialog
          e.stopPropagation()
          if (e.key === 'Escape') onCancel()
        }}
      >
        <div className="cmp-head">
          <CloudOff size={18} />
          <h3 id="rmt-title">Provide remote {include.via === 'include' ? 'include' : 'extends file'}</h3>
          <button className="btn ghost icon" onClick={onCancel} aria-label="Close">
            <X size={16} />
          </button>
        </div>
        <dl className="rmt-ref">
          <dt>{KIND_TEXT[ref.kind]}</dt>
          <dd className="mono">{ref.label}</dd>
          <dt>Written in</dt>
          <dd className="mono">
            {include.file}:{include.line}
          </dd>
          <dt>{ref.isDir ? 'Looks for' : 'File'}</dt>
          <dd className="mono">{ref.isDir ? `${target} (or compose.yml, docker-compose.yml) in ${ref.path || 'the root folder'}` : target}</dd>
        </dl>
        <p className="rmt-why">{NO_DOWNLOAD_TEXT}</p>
        <p className="muted">
          Pick the file itself, or the {ref.kind === 'git' ? 'repository' : 'artifact'} folder or .zip that contains it. Files are read in your browser and stored with this
          project as <code className="mono">{ref.root}/…</code>; nothing is uploaded.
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
            void handle(readDataTransfer(e.dataTransfer))
          }}
        >
          <Upload size={18} />
          <span>{busy ? 'Reading files…' : 'Drop the file, a folder or a .zip here'}</span>
          <div className="cmp-actions">
            <button ref={first} className="btn" disabled={busy} onClick={() => fileInput.current?.click()}>
              <FileArchive size={15} /> File or .zip
            </button>
            <button className="btn" disabled={busy} onClick={() => dirInput.current?.click()}>
              <FolderOpen size={15} /> Folder
            </button>
          </div>
          <input
            ref={fileInput}
            type="file"
            multiple
            accept=".yml,.yaml,.env,.zip,.dockerfile,Dockerfile,Containerfile"
            hidden
            data-testid="remote-files"
            onChange={(e) => {
              const fl = e.target.files
              if (fl?.length) void handle(readFileList(fl))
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
              if (fl?.length) void handle(readFileList(fl))
            }}
          />
        </div>
        {error ? (
          <div className="cmp-error" role="alert">
            {error}
          </div>
        ) : null}
        <p className="cmp-note">
          Tip: upload a folder named <code className="mono">{repoFolder}</code>
          {ref.ref ? (
            <>
              {' '}
              or <code className="mono">
                {repoFolder}-{ref.ref}
              </code>
            </>
          ) : null}{' '}
          together with your project and it is matched to this include automatically.
        </p>
      </div>
    </div>
  )
}
