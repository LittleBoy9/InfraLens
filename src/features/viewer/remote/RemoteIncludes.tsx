import { CircleCheck, CloudOff, FilePlus, X } from 'lucide-react'
import type { Project } from '../../../core/model/build'
import { expectedPath, KIND_TEXT, NO_DOWNLOAD_TEXT, REMOTE_DIR, type RemoteInclude } from '../../../core/adapters/composeRemote'
import { Icon } from '../../../components/Icon'

interface Actions {
  onProvide: (r: RemoteInclude) => void
  /** drop the files provided for it (virtual `.remote/…` files only) */
  onRemove: (r: RemoteInclude) => void
}

const iconOf = (r: RemoteInclude) => (r.ref.kind === 'git' ? 'GitBranch' : r.ref.kind === 'oci' ? 'Package' : 'Globe')
const isProvided = (r: RemoteInclude) => !!r.mapped?.startsWith(`${REMOTE_DIR}/`)

/** Overview list: every remote include / extends source, whether it has a file yet, and how to add one. */
export function RemoteIncludesOverview({ project, onPick, onProvide, onRemove }: Actions & { project: Project; onPick: (id: string) => void }) {
  const list = project.remoteIncludes
  if (!list.length) return null
  const missing = list.filter((r) => !r.mapped).length
  return (
    <section className="rmt-list" aria-label="Remote includes">
      <h4>
        <CloudOff size={14} /> Remote includes <span className="chip">{missing ? `${missing} unresolved` : 'all provided'}</span>
      </h4>
      <p className="muted">{NO_DOWNLOAD_TEXT}</p>
      {list.map((r) => (
        <div key={`${r.file}:${r.line}:${r.ref.raw}`} className={`rmt-row ${r.mapped ? 'ok' : ''}`}>
          <Icon name={iconOf(r)} size={14} />
          {r.nodeId ? (
            <button className="rmt-text" onClick={() => onPick(r.nodeId!)} title={r.ref.raw}>
              <span className="mono">{r.ref.label}</span>
              <em>
                not provided · {r.file}:{r.line}
              </em>
            </button>
          ) : (
            <span className="rmt-text" title={r.ref.raw}>
              <span className="mono">{r.ref.label}</span>
              <em>
                <CircleCheck size={11} /> using {r.mapped}
              </em>
            </span>
          )}
          {!r.mapped ? (
            <button className="btn" onClick={() => onProvide(r)}>
              <FilePlus size={14} /> Provide…
            </button>
          ) : isProvided(r) ? (
            <button className="btn ghost icon" onClick={() => onRemove(r)} title="Remove the files you added for this include" aria-label={`Remove the files added for ${r.ref.label}`}>
              <X size={14} />
            </button>
          ) : (
            <span className="chip" title="Matched to a folder in your upload named after the repository">
              from upload
            </span>
          )}
        </div>
      ))}
    </section>
  )
}

/** Details panel section for a remote include's placeholder card. */
export function RemoteNodeSection({ include, onProvide }: { include: RemoteInclude; onProvide: (r: RemoteInclude) => void }) {
  const { ref } = include
  return (
    <section className="rmt-node">
      <h4>
        <CloudOff size={14} /> Not downloaded: add the file
      </h4>
      <div className="attr-table">
        <div className="attr-row">
          <span className="attr-k">Source</span>
          <span className="attr-v">{KIND_TEXT[ref.kind]}</span>
        </div>
        <div className="attr-row">
          <span className="attr-k">Location</span>
          <span className="attr-v mono rmt-wrap">{ref.raw}</span>
        </div>
        {ref.ref ? (
          <div className="attr-row">
            <span className="attr-k">{ref.kind === 'oci' ? 'Tag / digest' : 'Ref'}</span>
            <span className="attr-v mono">{ref.ref}</span>
          </div>
        ) : null}
        <div className="attr-row">
          <span className="attr-k">{ref.isDir ? 'Folder' : 'Path'}</span>
          <span className="attr-v mono">{ref.path || '/'}</span>
        </div>
        <div className="attr-row">
          <span className="attr-k">Stored as</span>
          <span className="attr-v mono" title={expectedPath(ref)}>
            {expectedPath(ref)}
          </span>
        </div>
      </div>
      <button className="btn primary full" onClick={() => onProvide(include)}>
        <FilePlus size={14} /> Provide the file…
      </button>
      <p className="muted">
        Or upload your project again together with a folder named <code className="mono">{ref.repo.split('/').pop() || ref.host}</code> that contains{' '}
        <code className="mono">{expectedPath(ref).slice(ref.root.length + 1)}</code>; it is matched automatically.
      </p>
    </section>
  )
}
