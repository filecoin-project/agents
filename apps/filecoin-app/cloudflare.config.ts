import { defineConfig } from 'cf/config'

export default defineConfig({
  // FilOz Cloudflare account, which holds the filecoin.cloud zone.
  accountId: 'ea5f8b8a063d8e31ae32dec2e89342d5',
  worker: {
    name: 'fil-app',
    // TanStack Start renders pages in the Worker; the Cloudflare Vite plugin
    // serves the client build as static assets. `src/server.ts` wraps Start's
    // handler to answer Markdown-only requests in Markdown.
    entrypoint: './src/server.ts',
    compatibilityDate: '2026-08-15',
    compatibilityFlags: ['nodejs_compat'],
    domains: ['poc.filecoin.cloud'],
    workersDev: false,
    previewUrls: true,
    // `enabled` alone turns on logs only; traces show the server renders'
    // subrequests to filecoin-api.
    // https://developers.cloudflare.com/workers/observability/traces/
    observability: {
      enabled: true,
      headSamplingRate: 1,
      logs: { enabled: true, invocationLogs: true },
      traces: { enabled: true, headSamplingRate: 1 },
    },
  },
})
