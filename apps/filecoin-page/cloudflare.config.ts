import { bindings, defineConfig, triggers } from 'cf/config'

export default defineConfig({
  // The account that holds the filecoin.page zone. Set `accountId` here, or
  // CLOUDFLARE_ACCOUNT_ID in the environment, before the first deploy.
  worker: {
    name: 'filecoin-page',
    entrypoint: './worker/index.ts',
    compatibilityDate: '2026-08-15',
    assets: {
      // A missing file is the Worker's to answer: the shell for a content path,
      // a real 404 under /_fp/. The SPA fallback would answer a missing hashed
      // asset with HTML and a 200.
      notFoundHandling: 'none',
      // Built files are served without running the Worker. A negative rule
      // never reaches the Worker, so /_fp/browse/, which needs the shell, is
      // left out of them.
      runWorkerFirst: ['/*', '!/_fp/assets/*', '!/_fp/sw.js', '!/_fp/icon.svg'],
    },
    env: {
      ASSETS: bindings.assets(),
    },
    // The apex: the home page, and /ipfs/{cid} and /ipns/{domain} redirects.
    domains: ['filecoin.page'],
    triggers: [
      // One origin per root CID or DNSLink name. Needs a proxied wildcard DNS record
      // (`*` AAAA 100::), which Universal SSL covers at one level.
      triggers.fetch({
        pattern: '*.filecoin.page/*',
        zone: 'filecoin.page',
      }),
    ],
    workersDev: false,
    previewUrls: false,
    observability: {
      enabled: true,
      logs: { enabled: true, invocationLogs: true },
      traces: { enabled: true },
    },
  },
})
