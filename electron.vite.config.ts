import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { resolve } from 'path'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: { '@shared': resolve(__dirname, 'src/shared') }
    },
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          'background-worker': resolve(__dirname, 'src/main/background-worker.ts'),
          // startup lifecycle probe (run under Electron by
          // Scripts/verify_startup_rollback.mjs — the production lifecycle
          // path exercised end-to-end)
          probe: resolve(__dirname, 'src/main/probe-startup.ts'),
          engine: resolve(__dirname, 'src/engine/index.ts'),
          // scripting worker entry (worker_threads): built as a CJS sibling of
          // engine.js; scripting-host.ts resolves it via __dirname at runtime
          'scripting-worker': resolve(__dirname, 'src/engine/scripting-worker.ts')
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: { '@shared': resolve(__dirname, 'src/shared') }
    }
  },
  renderer: {
    plugins: [react()],
    resolve: {
      alias: { '@shared': resolve(__dirname, 'src/shared'), '@': resolve(__dirname, 'src/renderer/src') }
    },
    worker: { format: 'es' }
  }
})
