import { Component, type ReactNode } from 'react'
import { Logo } from './Logo'
import './screen-loader.css'

/** Thin indeterminate bar across the top while a lazy screen loads (old screen stays visible). */
export function ScreenProgress({ label }: { label: string }) {
  return (
    <div className="screen-progress" role="progressbar" aria-label={label} aria-busy="true">
      <span />
    </div>
  )
}

/** Suspense fallback: same background as every screen, so nothing jumps when it resolves. */
export function ScreenFallback({ label }: { label: string }) {
  return (
    <div className="screen-fallback" role="status" aria-live="polite">
      <Logo size={28} />
      <span>{label}</span>
    </div>
  )
}

interface BoundaryProps {
  children: ReactNode
  onHome: () => void
}

/** A lazy chunk can fail to load (offline, or a new deploy removed the old hashed file). */
export class ScreenBoundary extends Component<BoundaryProps, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (!this.state.failed) return this.props.children
    return (
      <div className="screen-fallback" role="alert">
        <Logo size={28} />
        <b>This part of InfraLens could not be loaded.</b>
        <span>Check your connection and reload the page.</span>
        <div className="screen-fallback-actions">
          <button className="btn primary" onClick={() => location.reload()}>
            Reload
          </button>
          <button
            className="btn"
            onClick={() => {
              this.setState({ failed: false })
              this.props.onHome()
            }}
          >
            Back to start
          </button>
        </div>
      </div>
    )
  }
}
