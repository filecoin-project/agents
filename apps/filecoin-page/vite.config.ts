import { fileURLToPath, URL } from 'node:url'
import { cloudflare } from '@cloudflare/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

/**
 * Serve the service worker in development. The built worker is one file at
 * `/_fp/sw.js`, written by `vite.sw.config.ts`. In development the same URL
 * is a module that imports the source, so Vite transforms it like any other
 * module. `Service-Worker-Allowed` lets a script under `/_fp/` control `/`.
 *
 * @see https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Service-Worker-Allowed
 */
function devServiceWorker(): Plugin {
  return {
    name: 'filecoin-page:dev-service-worker',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.split('?')[0] !== '/_fp/sw.js') return next()
        response.setHeader('content-type', 'text/javascript')
        response.setHeader('service-worker-allowed', '/')
        response.setHeader('cache-control', 'no-cache')
        response.end("import '/src/sw/index.ts'\n")
      })
    },
  }
}

/**
 * The page and the Worker. Everything the app owns is built under `/_fp/`,
 * the one prefix reserved on a content origin, so a stored site keeps
 * `/assets/` and every other path for itself.
 *
 * @see https://developers.cloudflare.com/workers/vite-plugin/
 */
export default defineConfig({
  plugins: [devServiceWorker(), react(), tailwindcss(), cloudflare()],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  build: {
    target: 'es2023',
    // Browsers with light-dark(), so the stylesheet ships as written.
    cssTarget: ['chrome123', 'firefox120', 'safari17.5'],
    assetsDir: '_fp/assets',
    // The viewers load on demand, so their size does not slow the shell.
    chunkSizeWarningLimit: 2500,
  },
  server: {
    // Every root CID is its own host: {cid}.localhost.
    allowedHosts: ['.localhost'],
    headers: { 'service-worker-allowed': '/' },
  },
  preview: { allowedHosts: ['.localhost'] },
})
