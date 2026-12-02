/** Monochrome mark: a lens (rounded square) looking at a small graph. */
export function Logo({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden className="logo-mark">
      <rect x="1" y="1" width="30" height="30" rx="8" style={{ fill: 'var(--text)' }} />
      <path d="M10 11 L16 21 L22 11" fill="none" strokeWidth="1.8" strokeLinecap="round" style={{ stroke: 'var(--bg)', opacity: 0.55 }} />
      <circle cx="10" cy="11" r="3" style={{ fill: 'var(--bg)' }} />
      <circle cx="22" cy="11" r="3" style={{ fill: 'var(--bg)' }} />
      <circle cx="16" cy="21.5" r="3.4" style={{ fill: 'var(--bg)' }} />
    </svg>
  )
}
