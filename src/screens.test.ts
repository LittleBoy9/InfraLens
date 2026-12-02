import { describe, expect, it } from 'vitest'
import { loadBuilder, loadViewer, preloadScreen } from './screens'

// App.tsx maps these modules to React.lazy by export name; a rename would only fail at runtime.
describe('lazy screens', () => {
  it('viewer chunk exports Workspace', async () => {
    expect(typeof (await loadViewer()).Workspace).toBe('function')
  })

  it('builder chunk exports Builder', async () => {
    expect(typeof (await loadBuilder()).Builder).toBe('function')
  })

  it('preloading never throws', () => {
    expect(() => preloadScreen('viewer')).not.toThrow()
    expect(() => preloadScreen('builder')).not.toThrow()
  })
})
