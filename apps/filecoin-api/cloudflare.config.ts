import { bindings, defineConfig, triggers } from 'cf/config'

// One Hyperdrive config per network. Create with:
//   cf hyperdrive create --name fil-api-calibration --origin-scheme postgresql ...
// Local dev reads CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING> from .env.
const HYPERDRIVE = {
  HYPERDRIVE_CALIBRATION: bindings.hyperdrive({
    id: '09dbc3226bff4457a7a41f5e48041a69',
  }),
  HYPERDRIVE_MAINNET: bindings.hyperdrive({
    id: 'fcdad634474a4b8bb15649ba2b002c3a',
  }),
}

export default defineConfig(({ isPreview, mode }) => ({
  // FilOz Cloudflare account, which holds the filecoin.cloud zone.
  accountId: 'ea5f8b8a063d8e31ae32dec2e89342d5',
  worker: {
    name: 'fil-api',
    entrypoint: './src/index.ts',
    compatibilityDate: '2026-08-15',
    compatibilityFlags: ['nodejs_compat'],
    // Production is served from these hostnames only; Previews use workers.dev.
    // The MCP hosts serve only the MCP endpoint, at `/` (see src/mcp-host.ts).
    // filecoin.io's DNS is on DNSimple, so its hostnames are Cloudflare for SaaS
    // custom hostnames on the filecoin.cloud zone, reached by Worker routes.
    // https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/start/advanced-settings/worker-as-origin/
    domains: ['api.filecoin.cloud', 'mcp.filecoin.cloud'],
    ...(isPreview
      ? {}
      : {
          triggers: [
            triggers.fetch({
              pattern: 'api.filecoin.io/*',
              zone: 'filecoin.cloud',
            }),
            triggers.fetch({
              pattern: 'mcp.filecoin.io/*',
              zone: 'filecoin.cloud',
            }),
          ],
        }),
    workersDev: false,
    previewUrls: true,
    // Run next to Hyperdrive's connection pool, which sits in Frankfurt for the
    // Helsinki indexer databases. Previews ignore it today. See README "Placement".
    // https://developers.cloudflare.com/workers/configuration/placement/
    placement: { region: 'gcp:europe-west3' },
    observability: {
      enabled: true,
      headSamplingRate: 1,
      logs: { enabled: true, invocationLogs: true },
      traces: { enabled: true, headSamplingRate: 1 },
    },
    // MCP_HOSTS: comma-separated hostnames that serve only the MCP endpoint.
    // MCP_PUBLIC_URL: the MCP endpoint the server card advertises on every host.
    // Development and Previews empty it so each advertises its own endpoint.
    // IPNI_URL: IPNI instance /get/{cid} asks, with delegated routing, when the
    // indexer has no copy. See docs/filecoin/retrieval.md.
    // Previews read the same read-only databases but count against separate rate limits.
    env: isPreview
      ? {
          ...HYPERDRIVE,
          MCP_HOSTS: bindings.text(''),
          MCP_PUBLIC_URL: bindings.text(''),
          IPNI_URL: bindings.text('https://cid.contact'),
          RATE_LIMIT_API: bindings.rateLimit({
            namespace: '2001',
            simple: { limit: 120, period: 60 },
          }),
          RATE_LIMIT_MCP: bindings.rateLimit({
            namespace: '2002',
            simple: { limit: 120, period: 60 },
          }),
        }
      : {
          ...HYPERDRIVE,
          MCP_HOSTS: bindings.text('mcp.filecoin.io,mcp.filecoin.cloud'),
          MCP_PUBLIC_URL: bindings.text(
            mode === 'development' ? '' : 'https://mcp.filecoin.io'
          ),
          IPNI_URL: bindings.text('https://cid.contact'),
          RATE_LIMIT_API: bindings.rateLimit({
            namespace: '1001',
            simple: { limit: 120, period: 60 },
          }),
          RATE_LIMIT_MCP: bindings.rateLimit({
            namespace: '1002',
            simple: { limit: 120, period: 60 },
          }),
        },
  },
}))
