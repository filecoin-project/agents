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
    target: 'es2023',
    outDir: 'dist/client/_fp',
    emptyOutDir: false,
    lib: { entry: 'src/sw/index.ts', formats: ['es'], fileName: () => 'sw.js' },
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
})
