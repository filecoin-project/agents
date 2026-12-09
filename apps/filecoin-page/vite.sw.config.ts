import { defineConfig } from 'vite'

/**
 * The service worker, built as one self-contained file. A service worker
 * cannot load code on demand, so it has no chunks, and its URL has no hash:
 * the browser finds an update by fetching the same URL again.
 *
 * @see https://web.dev/articles/service-worker-lifecycle
 */
export default defineConfig({
  publicDir: false,
  build: {
    target: 'esnext',
    outDir: '.cloudflare/output/v1/workers/default/assets/_fp',
    emptyOutDir: false,
    lib: { entry: 'src/sw/index.ts', formats: ['es'], fileName: () => 'sw.js' },
    rolldownOptions: { output: { codeSplitting: false } },
  },
})
