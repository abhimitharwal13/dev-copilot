import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'
import JavaScriptObfuscator from 'javascript-obfuscator'
import type { Plugin } from 'vite'

/**
 * Scrambles the main-process code before it is compiled to bytecode: every string (prompts,
 * the license format, the tamper seal) is moved into an RC4-encrypted table decoded only at
 * run time, names are replaced and control flow is shuffled. So `strings` on the bytecode
 * shows nothing readable, and a decompiler gives back noise instead of the code.
 */
function obfuscateMain(): Plugin {
  return {
    name: 'dev-copilot:obfuscate-main',
    apply: 'build',
    renderChunk(code) {
      const result = JavaScriptObfuscator.obfuscate(code, {
        target: 'node',
        compact: true,
        identifierNamesGenerator: 'hexadecimal',
        stringArray: true,
        stringArrayEncoding: ['rc4'],
        stringArrayThreshold: 1,
        stringArrayRotate: true,
        stringArrayShuffle: true,
        stringArrayWrappersCount: 2,
        stringArrayWrappersType: 'function',
        splitStrings: true,
        splitStringsChunkLength: 8,
        transformObjectKeys: true,
        numbersToExpressions: true,
        controlFlowFlattening: true,
        controlFlowFlatteningThreshold: 0.5,
        simplify: true,
        // Bytecode has no function source text, which these two rely on.
        selfDefending: false,
        debugProtection: false,
        sourceMap: false
      })
      return { code: result.getObfuscatedCode(), map: null }
    }
  }
}

export default defineConfig({
  // Source protection for installed builds: the main process (prompts, license check) ships as
  // V8 bytecode instead of readable JS, and everything is minified without source maps.
  main: { plugins: [obfuscateMain()], build: { bytecode: true, minify: true, sourcemap: false } },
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
