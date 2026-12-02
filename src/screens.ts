// The viewer and the builder are loaded on demand so the landing page ships without
// React Flow, ELK, html-to-image or JSZip. App.tsx wraps these in React.lazy; the
// landing page calls preloadScreen() on hover / focus so the chunk is usually warm
// by the time the click lands. import() caches the module, so calling these twice is free.

export const loadViewer = () => import('./features/viewer/Workspace')
export const loadBuilder = () => import('./features/builder/Builder')

export type Screen = 'viewer' | 'builder'

/** fire-and-forget warm-up; a failure here is retried (and surfaced) by the real lazy load */
export function preloadScreen(screen: Screen): void {
  ;(screen === 'viewer' ? loadViewer() : loadBuilder()).catch(() => {})
}
