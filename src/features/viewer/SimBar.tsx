import { Pause, Play, RotateCcw, SkipBack, SkipForward, Video, VideoOff, X } from 'lucide-react'
import { nodeLabel, type Project } from '../../core/model/build'

export interface SimControl {
  kind: 'apply' | 'destroy'
  step: number // -1 = not started, order.length = finished
  playing: boolean
  speed: number
  follow: boolean
}

interface Props {
  project: Project
  order: string[][]
  sim: SimControl
  onChange: (s: Partial<SimControl>) => void
  onClose: () => void
  onPick: (id: string) => void
}


export function SimBar({ project, order, sim, onChange, onClose, onPick }: Props) {
  const total = order.length
  const finished = sim.step >= total
  const current = sim.step >= 0 && sim.step < total ? order[sim.step] : []
  const v = project.verbs
  const verb = sim.kind === 'apply' ? v.doing : v.undoing
  const resCount = order.reduce((s, w) => s + w.length, 0)

  let caption: React.ReactNode
  if (sim.step < 0) caption = <>Ready: <code>{sim.kind === 'apply' ? v.upCmd : v.downCmd}</code> will handle {resCount} objects in {total} steps. Press play.</>
  else if (finished)
    caption =
      sim.kind === 'apply' ? (
        <>
          <b>Done!</b> {resCount} objects ready after {total} steps.
        </>
      ) : (
        <>
          <b>All removed.</b> Things were taken down in reverse dependency order.
        </>
      )
  else
    caption = (
      <>
        <b>
          Step {sim.step + 1}/{total}: {verb} {current.length} {current.length === 1 ? 'object' : 'objects'}
          {current.length > 1 ? ' in parallel' : ''}.
        </b>{' '}
        {sim.kind === 'apply'
          ? sim.step === 0
            ? 'These depend on nothing else, so they go first.'
            : 'Everything they depend on already exists.'
          : 'Nothing remaining depends on these any more.'}
      </>
    )

  return (
    <div className={`simbar ${sim.kind}`}>
      <div className="simbar-top">
        <span className={`sim-pill ${sim.kind}`}>{sim.kind === 'apply' ? v.upCmd : v.downCmd}</span>
        <div className="sim-controls">
          <button className="btn ghost icon" title="Restart" onClick={() => onChange({ step: -1, playing: false })}>
            <RotateCcw size={15} />
          </button>
          <button className="btn ghost icon" title="Previous step" disabled={sim.step < 0} onClick={() => onChange({ step: sim.step - 1, playing: false })}>
            <SkipBack size={15} />
          </button>
          <button
            className="btn primary icon sim-play"
            title={sim.playing ? 'Pause' : 'Play'}
            onClick={() => (finished ? onChange({ step: -1, playing: true }) : onChange({ playing: !sim.playing }))}
          >
            {sim.playing ? <Pause size={16} /> : <Play size={16} />}
          </button>
          <button className="btn ghost icon" title="Next step" disabled={finished} onClick={() => onChange({ step: sim.step + 1, playing: false })}>
            <SkipForward size={15} />
          </button>
        </div>
        <div className="seg sim-speed">
          {[0.5, 1, 2, 4].map((s) => (
            <button key={s} className={sim.speed === s ? 'on' : ''} onClick={() => onChange({ speed: s })}>
              {s}×
            </button>
          ))}
        </div>
        <button className={`btn ghost ${sim.follow ? 'on-toggle' : ''}`} onClick={() => onChange({ follow: !sim.follow })} title="Camera follows the active step">
          {sim.follow ? <Video size={15} /> : <VideoOff size={15} />} Follow
        </button>
        <div className="sim-caption">{caption}</div>
        <button className="btn ghost icon" onClick={onClose} title="Exit simulation">
          <X size={16} />
        </button>
      </div>
      <div className="sim-track">
        {order.map((w, i) => (
          <button
            key={i}
            className={`sim-seg ${i < sim.step ? 'done' : i === sim.step ? 'active' : ''}`}
            style={{ flexGrow: Math.max(1, Math.sqrt(w.length)) }}
            onClick={() => onChange({ step: i, playing: false })}
            title={`Step ${i + 1}: ${w.map((id) => nodeLabel(project, id)).join(', ')}`}
          >
            <span>{i + 1}</span>
          </button>
        ))}
      </div>
      {current.length ? (
        <div className="sim-items">
          {current.map((id) => {
            const n = project.nodes.get(id)
            return (
              <button key={id} className="wave-chip mono" onClick={() => onPick(id)}>
                {n?.kind === 'data' ? (n.format === 'terraform' ? 'read ' : 'pull ') : ''}
                {nodeLabel(project, id)}
              </button>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}
