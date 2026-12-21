import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'

export default defineConfig({
  // Source protection for installed builds: the main process (prompts, license check) ships as
  // V8 bytecode instead of readable JS, and everything is minified without source maps.
  main: { build: { bytecode: true, minify: true, sourcemap: false } },
  // Sandboxed preloads cannot load bytecode; the preload is only the IPC bridge, so minify it.
  preload: { build: { minify: true, sourcemap: false } },
  renderer: {
    plugins: [react()],
    build: {
      minify: true,
      sourcemap: false,
      rolldownOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          // The full-screen region picker for screen capture.
          capture: resolve(__dirname, 'src/renderer/capture.html'),
          // Shown instead of the overlay until a license key is entered.
          activate: resolve(__dirname, 'src/renderer/activate.html')
        }
      }
    }
  }
})
