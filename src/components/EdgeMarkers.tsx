/** Arrowhead <marker> definitions shared by the viewer and builder canvases (referenced as url(#tv-arrow-*)). */
export function EdgeMarkers() {
  const mk = (id: string, color: string) => (
    <marker id={id} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="11" markerHeight="11" markerUnits="userSpaceOnUse" orient="auto-start-reverse">
      <path d="M 0 0 L 10 5 L 0 10 z" style={{ fill: color }} />
    </marker>
  )
  return (
    <svg className="edge-markers" aria-hidden style={{ position: 'absolute', width: 0, height: 0 }}>
      <defs>
        {mk('tv-arrow-base', 'var(--edge)')}
        {mk('tv-arrow-hl', 'var(--edge-hl)')}
        {mk('tv-arrow-done', 'var(--ok)')}
      </defs>
    </svg>
  )
}
