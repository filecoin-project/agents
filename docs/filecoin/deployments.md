# Deployments and domains

The API and web app run in the FilOz Cloudflare account on the `filecoin.cloud` zone. The browser gateway runs in a separate account on the `filecoin.page` zone.

| Production hosts                        | Worker                                                           | What it serves                                                                                                                         |
| --------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `api.filecoin.io`, `api.filecoin.cloud` | [`fil-api`](../../apps/filecoin-api/cloudflare.config.ts)        | REST, retrieval, the CLI installer and update manifest, MCP at `/mcp`, and the card at `/mcp/server-card`                              |
| `mcp.filecoin.io`, `mcp.filecoin.cloud` | [`fil-api`](../../apps/filecoin-api/src/mcp-host.ts)             | MCP at `/` and the card at `/server-card`                                                                                              |
| `poc.filecoin.cloud`                    | [`fil-app`](../../apps/filecoin-app/cloudflare.config.ts)        | [Agent discovery](agent-discovery.md), docs, explorer, and wallet dashboard                                                            |
| `filecoin.page`, `*.filecoin.page`      | [`filecoin-page`](../../apps/filecoin-page/cloudflare.config.ts) | Gateway home page, redirects, and a separate [browser origin](filecoin-page.md#addresses) for each root CID, PieceCID, or DNSLink name |

## Subdomains of filecoin.io

The Filecoin web team runs `filecoin.io`. Its DNS is on DNSimple. [Cloudflare for SaaS](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/start/advanced-settings/worker-as-origin/) routes the API and MCP hostnames through the `filecoin.cloud` zone.

| Where                                                          | Configuration                                                                                                                                                                                                                                        |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DNSimple                                                       | Both `api.filecoin.io` and `mcp.filecoin.io` have CNAME records pointing to `fallback.filecoin.cloud`.                                                                                                                                               |
| Cloudflare DNS                                                 | The proxied `fallback.filecoin.cloud AAAA 100::` record provides the fallback origin. The Worker handles requests.                                                                                                                                   |
| **SSL/TLS > Custom Hostnames**                                 | Register both `.io` hostnames on `filecoin.cloud` with [HTTP certificate validation](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/security/certificate-management/issue-and-validate/validate-certificates/http/). |
| [API deployment](../../apps/filecoin-api/cloudflare.config.ts) | The deploy creates Worker routes for `api.filecoin.io/*` and `mcp.filecoin.io/*`. The [custom hostname setup](../../apps/filecoin-api/README.md#setup) is a separate, one-time step.                                                                 |

Coordinate changes to the fallback origin with the zone owner. Other custom hostnames on the zone share it.

## Subdomains of filecoin.cloud

The API, MCP, and prototype hosts use [Worker Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/). Cloudflare creates the DNS records and certificates at deploy time. An existing CNAME blocks creation of a Custom Domain. Older plugins and connectors still use `https://api.filecoin.cloud/mcp`.

## Same-zone fetches

The [web app's API client](../../apps/filecoin-app/src/lib/api/client.ts) uses `https://api.filecoin.cloud` in the browser and during server rendering. Within the same zone, a Worker's `fetch()` can reach another Worker's [Custom Domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/#worker-to-worker-communication) but skips the route for `api.filecoin.io`.

The app advertises `https://api.filecoin.io` in retrieval links and discovery files. Setting [`VITE_FILECOIN_API_URL`](../../apps/filecoin-app/src/config/env.ts) changes both URLs. It also sets the MCP endpoint to `<API URL>/mcp` unless `VITE_FILECOIN_MCP_URL` overrides it.

## Other clients

- The [CLI](../../packages/filecoin-cli/src/globals.ts) uses `FILECOIN_API_URL` for API reads and retrieval links. The [update check](../../packages/filecoin-cli/src/cli.ts) always uses `https://api.filecoin.io/latest.json`.
- The [gateway](../../apps/filecoin-page/src/shared/config.ts) uses `VITE_FILECOIN_API`. Both the CLI and gateway default to `https://api.filecoin.io`.
- The [plugin](../../plugins/filecoin/mcp.json), [Claude manifest](../../plugins/filecoin/.claude-plugin/plugin.json), and production server cards use `https://mcp.filecoin.io`.

## Deployments and previews

Each workflow deploys on pushes to `main` that match its path filters. The [API](../../.github/workflows/filecoin-api.yml) and [web app](../../.github/workflows/filecoin-app.yml) workflows also create `workers.dev` previews for matching pull requests from this repository and remove them on close. API previews advertise their own `/mcp` endpoint.

The [gateway workflow](../../.github/workflows/filecoin-page.yml) has no preview job because preview URLs lack wildcard subdomains. The [gateway setup](../../apps/filecoin-page/README.md#deploy) requires a Custom Domain for `filecoin.page`, a proxied `* AAAA 100::` record, and a Worker route for `*.filecoin.page/*`.
