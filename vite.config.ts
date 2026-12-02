/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { configDefaults } from 'vitest/config'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  build: {
    rolldownOptions: {
      output: {
        // The viewer and builder are lazy (src/screens.ts). ELK gets a stable chunk of its own so
        // it caches across deploys and downloads in parallel with the viewer code. (Don't add
        // groups for packages React-dependent code shares, e.g. @xyflow: the group then absorbs
        // React and drags itself into the landing chunk's imports.)
        codeSplitting: {
          groups: [{ name: 'elk', test: /[\\/]node_modules[\\/]elkjs[\\/]/ }],
        },
      },
    },
    // ELK alone is ~1.4 MB minified and can't be split further; it only loads with the viewer.
    chunkSizeWarningLimit: 1500,
  },
  test: {
    // local agent worktrees hold full copies of the repo; don't run their tests
    exclude: [...configDefaults.exclude, '.claude/**'],
  },
})
