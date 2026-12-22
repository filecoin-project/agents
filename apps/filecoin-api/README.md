# filecoin-api

A Cloudflare Worker that serves a read-only REST API and an MCP server for Filecoin data: storage providers, data sets, pieces, Filecoin Pay rails and session keys. Data comes from the `ozone` schema that the [FilOzone indexer](https://github.com/FilOzone/indexer) writes to Postgres, read through [Hyperdrive](https://developers.cloudflare.com/hyperdrive/).

Built with [Hono](https://hono.dev), [`@hono/zod-openapi`](https://github.com/honojs/middleware/tree/main/packages/zod-openapi), the MCP TypeScript SDK's [`@modelcontextprotocol/server`](https://ts.sdk.modelcontextprotocol.io/v2/) and [postgres.js](https://github.com/porsager/postgres).

## Routes

| Route                                                                       | Description                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /`                                                                     | The API's name, release version, networks, and route paths, as JSON. Its `api` field is the prefix of the data routes, `/v1/{network}`. A `Link` header points to `/openapi.json` as `service-desc` and to `/docs` as `service-doc` ([RFC 8631](https://www.rfc-editor.org/rfc/rfc8631))                                                                        |
| `GET /openapi.json`                                                         | OpenAPI 3.1 document                                                                                                                                                                                                                                                                                                                                            |
| `GET /docs`                                                                 | API reference (Scalar)                                                                                                                                                                                                                                                                                                                                          |
| `POST /mcp`                                                                 | MCP server (Streamable HTTP, stateless)                                                                                                                                                                                                                                                                                                                         |
| `GET /mcp/server-card`                                                      | The MCP server's [server card](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/seps/2127-mcp-server-cards.md), at the location SEP-2127 reserves next to the endpoint (see [Server card](#server-card))                                                                                                                                  |
| `GET /.well-known/mcp/server-card.json`, `GET /.well-known/mcp-server-card` | The same card, at the paths of older drafts, which scanners still check                                                                                                                                                                                                                                                                                         |
| `GET /health`                                                               | Latest indexed block per network and indexer; `503` if a configured database fails                                                                                                                                                                                                                                                                              |
| `GET /get/{cid}`                                                            | Redirect to where a PieceCID or IPFS CID can be retrieved (see [Retrieval](#retrieval))                                                                                                                                                                                                                                                                         |
| `GET /install`                                                              | POSIX `sh` installer for standalone `filecoin` CLI executables on macOS and glibc Linux. Downloads from GitHub Releases, verifies SHA-256 against `/latest.json` (or `checksums.txt` when `FILECOIN_VERSION` is set), and installs atomically into `~/.local/bin/filecoin`                                                                                      |
| `GET /install.ps1`                                                          | PowerShell installer for standalone `filecoin` CLI executables on Windows x64. Downloads from GitHub Releases, verifies SHA-256 against `/latest.json` (or `checksums.txt` when `FILECOIN_VERSION` is set), installs atomically into `%USERPROFILE%\.local\bin\filecoin.exe`, and adds that folder to the User `PATH` unless `FILECOIN_NO_MODIFY_PATH=1` is set |
| `GET /latest.json`                                                          | Cached proxy of the `filecoin-cli-latest` GitHub Release manifest (`version` and per-platform `url` and `sha256`), fresh for 5 minutes and served stale for up to 24 hours via `caches.default`. Read by `/install`, `/install.ps1`, update notices, and `filecoin upgrade` across standalone and npm                                                           |

Every data route starts with the API version and the network: `/v1/calibration/...` or `/v1/mainnet/...`.

| Route                                                  | Filters                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/v1/{network}/status`                                 | none                                                                                                                                                                                                                                                                              |
| `/v1/{network}/providers`                              | `address`, `payee`, `approved`, `active`, `endorsed`                                                                                                                                                                                                                              |
| `/v1/{network}/providers/{providerId}`                 | none                                                                                                                                                                                                                                                                              |
| `/v1/{network}/data-sets`                              | `payer`, `providerId`, `deleted`, `withCdn`                                                                                                                                                                                                                                       |
| `/v1/{network}/data-sets/{dataSetId}`                  | none                                                                                                                                                                                                                                                                              |
| `/v1/{network}/data-sets/{dataSetId}/pieces`           | `removed`                                                                                                                                                                                                                                                                         |
| `/v1/{network}/data-sets/{dataSetId}/pieces/{pieceId}` | none                                                                                                                                                                                                                                                                              |
| `/v1/{network}/pieces`                                 | `payer`, `pieceCid` (a PieceCID v2; legacy v1 PieceCIDs and other strings return `400`), `rootCid` (the `ipfsRootCID` piece metadata, in any CID version or base; PieceCIDs and other strings return `400`), `providerId`, `removed` (at least one of the first four is required) |
| `/v1/{network}/rails`                                  | `payer`, `payee`, `operator`, `token`, `state` (`active`, `terminated` or `finalized`)                                                                                                                                                                                            |
| `/v1/{network}/rails/{railId}`                         | none                                                                                                                                                                                                                                                                              |
| `/v1/{network}/rails/{railId}/settlements`             | none                                                                                                                                                                                                                                                                              |
| `/v1/{network}/session-keys`                           | `rootAddress`, `sessionAddress`, `active`                                                                                                                                                                                                                                         |
| `/v1/{network}/session-keys/history`                   | `rootAddress`, `sessionAddress`                                                                                                                                                                                                                                                   |

Conventions:

- **Names.** Query parameters and response fields use camelCase, and the MCP tools take the same names.
- **Payer** is the client address that pays for a data set (`data_sets.payer`).
- **Session keys.** `rootAddress` is the wallet that authorized a key, which the SessionKeyRegistry calls `identity`. `sessionAddress` is the key's own address, which the registry calls `signer`. A permission's `name` is the id that `filecoin login --scopes` and the Filecoin Pay console take, such as `createDataSet`. The older `DeleteDataSet` typehashes are `deleteDataSet`. An unknown typehash has `name: null`.
- **IPFS root CIDs** in `rootCid` are normalized to base32 CIDv1, the form the indexer stores. The filter matches pieces in every data set, IPFS-indexed or not. Each piece returns its `rootCid` in the same form. `/get/{cid}` redirects a root CID only to a copy in an IPFS-indexed data set.
- **Rails** are rebuilt from Filecoin Pay events. Session keys are rebuilt from SessionKeyRegistry `AuthorizationsUpdated` events, keeping the latest expiry for each permission.
- **Amounts** are exact decimal strings in token units, such as `0.312` for 0.312 USDFC. The API knows USDFC and native FIL on each network. A rail or settlement in any other token has `decimals: null`, and its amounts stay in base units. `paymentRate` is per epoch. An epoch is 30 seconds, so a day has 2,880 epochs.
- **Times** are ISO 8601 strings in UTC. A session key's `expiresAt` is `null` when the permission is revoked.
- **Ids, block numbers, and epochs** are decimal strings. A piece's `size` is a number of bytes.
- **Addresses** are lowercase.
- **Missing values** are `null`. Every documented field is always present.
- **Pagination** uses `limit` (1–200, default 20) and an opaque `cursor`. Each response looks like `{ data, nextCursor }`.
- **Errors** look like `{ error: { code, message } }`.

### Versioning and deprecation

The data routes carry their version in the first path segment, `/v1`. The OpenAPI document lists them under `/v1`, and [`@filecoin-project/api-client`](../../packages/filecoin-api-client/README.md) calls them there. [`src/app.ts`](src/app.ts) sets the segment in `API_VERSION`.

The paths from before versioning, such as `/mainnet/providers`, are aliases of v1. They run the same handlers, middleware, and rate limit, but the OpenAPI document leaves them out. `filecoin` 0.8.0 and earlier, which released plugins run, and `@filecoin-project/api-client` 0.4.1 and earlier call these paths. So the aliases stay for as long as v1 does.

`/get/{cid}`, `/health`, `/install`, `/install.ps1`, `/latest.json`, `/openapi.json`, `/docs`, and the MCP routes have no version. `filecoin put` prints `/get/{cid}` links that people save and share, so that path doesn't change. MCP clients and the server agree on the MCP protocol version when they connect.

A change that keeps existing clients working lands in v1 without notice. Examples are a new route, a new optional query parameter, and a new response field. Clients must ignore response fields they don't know.

A breaking change ships under the next version, `/v2`. Breaking changes include these:

- Removing or renaming a route, a query parameter, or a response field
- Changing the type or meaning of a parameter or a field
- Making an optional parameter required, or changing its default

When `/v2` ships, v1 and its aliases become deprecated, and they keep working for at least six months. The OpenAPI document marks their operations `deprecated`, the filecoin-api changelog gives both dates, and each of their responses sends these headers:

| Header        | Value                                                                                                                                                     |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Deprecation` | The date that v1 became deprecated, such as `@1798761600` ([RFC 9745](https://www.rfc-editor.org/rfc/rfc9745))                                            |
| `Sunset`      | The earliest date that v1 can stop working, as an HTTP date, such as `Thu, 01 Jul 2027 00:00:00 GMT` ([RFC 8594](https://www.rfc-editor.org/rfc/rfc8594)) |
| `Link`        | `<https://poc.filecoin.cloud/docs/api#versioning>; rel="deprecation"`, the policy on the site                                                             |

After the `Sunset` date, v1 routes can return `410` with the error code `gone`. No route is deprecated now, so no response sends these headers.

### MCP hosts

The hostnames in the `MCP_HOSTS` variable of `cloudflare.config.ts`, separated by commas, serve only the MCP server and its server card. In production, they are `mcp.filecoin.io` and `mcp.filecoin.cloud`. Adding a hostname needs no code change. [`src/mcp-host.ts`](src/mcp-host.ts) wraps the Hono app and rewrites each request to an MCP host before the app sees it. The MCP hosts therefore share the `/mcp` handler, its rate limit, CORS, request ids, and tracing:

| Request on an MCP host                                                                                 | Result                                                                                     |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `POST /`                                                                                               | The MCP endpoint, the same as `POST https://api.filecoin.io/mcp`                           |
| `GET /`, `DELETE /`                                                                                    | `405`, as on `/mcp`, because the server is stateless                                       |
| `OPTIONS /`                                                                                            | The CORS preflight                                                                         |
| `GET /server-card`                                                                                     | The [server card](#server-card), the same as `GET https://api.filecoin.io/mcp/server-card` |
| `GET /.well-known/mcp/server-card.json`, `GET /.well-known/mcp-server-card`                            | The same card, at the paths of older drafts                                                |
| Any other path, such as `/mcp`, `/mcp/server-card`, `/health`, `/docs`, or `/v1/calibration/providers` | `404 not_found`                                                                            |

Plugins released before the MCP hosts existed, and connectors added by hand, point to `https://api.filecoin.cloud/mcp`. So `/mcp` keeps working on the API hosts. Previews set `MCP_HOSTS` to an empty string, so they serve the MCP server only at `/mcp`. [Deployments and domains](../../docs/filecoin/deployments.md) lists every hostname and how it reaches the Worker.

### Server card

The card describes the MCP server before a client connects: its name, title, description, icons, version, and Streamable HTTP endpoint. [`src/server-card.ts`](src/server-card.ts) builds it, and `serverInfo` reads the same name, title, and icons from there, so a client sees the same identity before and after it connects:

| Field                                  | Value                                                                                                                                                                                                                                          |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                                 | `io.filecoin/mcp`, which is `mcp.filecoin.io` in reverse-DNS form. The MCP registry entry uses the same name ([#75](https://github.com/filecoin-project/agents/issues/75))                                                                     |
| `title`                                | `Filecoin`                                                                                                                                                                                                                                     |
| `description`                          | `Read-only Filecoin data: storage providers, data sets, pieces, payment rails, and a docs search.` The card schema allows 100 characters at most                                                                                               |
| `icons`                                | A 192-pixel PNG and an SVG of the Filecoin logo, which filecoin-app serves at `https://poc.filecoin.cloud/icon-192.png` and `https://poc.filecoin.cloud/favicon.svg`. MCP clients that show icons must support PNG                             |
| `version`                              | The filecoin-api version                                                                                                                                                                                                                       |
| `remotes[0].url`                       | `MCP_PUBLIC_URL`, which is `https://mcp.filecoin.io` in production, on every host. Previews and `pnpm dev` set it to an empty string, so the card advertises the endpoint on the request's host: its root on an MCP host, and `/mcp` elsewhere |
| `remotes[0].supportedProtocolVersions` | `2026-07-28`, then the MCP SDK's `initialize` versions that include Streamable HTTP, from `2025-03-26`                                                                                                                                         |

The card is sent as `application/mcp-server-card+json`, with `Cache-Control: public, max-age=3600` and an `ETag`, and shares the REST API's rate limit.

### Retrieval

`GET /get/{cid}` redirects to a provider that serves a PieceCID v2 or an IPFS CID, or to filecoin.page. It looks the CID up in the indexer, then in the `provider` hint, then in IPNI at `IPNI_URL`, and caches the answers. [Retrieval through `/get/{cid}`](../../docs/filecoin/retrieval.md) describes its parameters, responses, headers, lookup order, and cache.

The MCP server offers one tool per data route: `get_status`, `list_providers`, `get_provider`, `list_data_sets`, `get_data_set`, `list_data_set_pieces`, `get_piece`, `list_pieces`, `list_rails`, `get_rail`, `list_rail_settlements`, `list_session_keys` and `list_session_key_events`. Each of these requires a `network` argument.

The server reports itself as `io.filecoin/mcp`, titled `Filecoin`, the same name and title as its [server card](#server-card), with the release version from [`src/app.ts`](src/app.ts), which release-please updates along with `openapi.json`. Every tool has a display `title`, such as `List storage providers`, and the `readOnlyHint`, `idempotentHint` and `openWorldHint` annotations. Clients match permission rules on the tool names, so renaming a tool breaks them; change its `title` instead.

The server serves two protocol eras over stateless Streamable HTTP. [`src/mcp/http.ts`](src/mcp/http.ts) sends a request without the per-request `_meta` of `2026-07-28`, such as `initialize`, to a transport for the `initialize` versions, which answers with plain JSON. Other requests go to the SDK's `createMcpHandler`, which serves `2026-07-28`. Because the tool list is fixed per deployment, the server advertises `tools.listChanged: false`. If a client calls `subscriptions/listen`, the server returns an empty acknowledgment and closes the stream right away. An unknown tool and a `tools/call` without a `name` return a JSON-RPC error with code `-32602`. Invalid arguments and failed calls return a tool result with `isError: true` and one `<code>: <message>` text item. Transport errors return a JSON-RPC error body instead of the REST API's error body. Examples are `400` for an unsupported `MCP-Protocol-Version` and `406` for a client that doesn't accept both `application/json` and `text/event-stream`. The server accepts every `Origin`. The spec asks servers to check `Origin` against DNS rebinding of local servers, and this server is public and reads no credentials.

`search_docs` searches the Filecoin docs at [docs.filecoin.io](https://docs.filecoin.io). It forwards the `query` to the `searchDocumentation` tool of GitBook's [hosted MCP server](https://gitbook.com/docs/ai-for-your-readers/mcp-servers-for-published-docs) for the site, `https://docs.filecoin.io/~gitbook/mcp`, with one stateless `tools/call`, and returns GitBook's page excerpts unchanged. [`src/mcp/docs-search.ts`](src/mcp/docs-search.ts) caches results in `caches.default`, keyed by the query trimmed, with whitespace collapsed and lowercased. A result is fresh for an hour and served stale for up to 24 hours while it is refreshed in the background. Failed searches are not cached and return a `docs_unavailable` tool error. The root span gets a `filecoin.docs_search.cache` attribute: `hit`, `stale` or `miss`.

## Development

Copy `.env.example` to `.env` (gitignored) and fill in a connection string for every Hyperdrive binding in `cloudflare.config.ts`. `cf dev` reads these from `.env` or the shell, not from `.dev.vars`:

```bash
cp .env.example .env
```

Then start the dev server:

```bash
pnpm --filter filecoin-api dev
```

In development mode (`mode === 'development'`), `cloudflare.config.ts` sets `MCP_PUBLIC_URL` to an empty string, so the server card advertises the dev server's own `/mcp` instead of production. `vite.config.ts` pins the dev server to port `8787`.

Scripts:

- `pnpm test`: vitest in workerd via `@cloudflare/vitest-plugin`, with a fake database. It fails when `openapi.json` differs from the document the Worker serves.
- `pnpm gen:openapi`: rewrites `openapi.json` from the routes. Run it after changing a route or schema, then `pnpm --filter @filecoin-project/api-client gen` to update the [client](../../packages/filecoin-api-client/README.md) types.
- `pnpm typecheck` regenerates `.cloudflare/types/index.d.ts` with `cf workers types` and runs `bun check`.
- `pnpm cf-typegen`: regenerates `.cloudflare/types/index.d.ts` from `cloudflare.config.ts`

## Deploy

[`.github/workflows/filecoin-api.yml`](../../.github/workflows/filecoin-api.yml) deploys automatically:

| Trigger                        | Result                                                                                                                                                                                                                                                                                                          |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Push to `main`                 | Runs build (`cf build`), typecheck, tests and lint, then `cf deploy --prebuilt` to https://api.filecoin.io and https://mcp.filecoin.io, and to https://api.filecoin.cloud and https://mcp.filecoin.cloud. Probes `/health` on https://api.filecoin.io, and sends an MCP `initialize` to https://mcp.filecoin.io |
| Pull request opened or updated | `cf previews deploy --preview-name pr-<number>` creates a [Worker Preview](https://developers.cloudflare.com/workers/previews/) on `workers.dev`, probes `/health` and comments its URL on the PR                                                                                                               |
| Pull request closed            | `cf previews delete pr-<number> --worker fil-api --force` removes the preview                                                                                                                                                                                                                                   |

The production deploy uses the `fil-api-production` GitHub environment, so its deployment history, URL and any protection rules stay separate from filecoin-app's. The workflow only runs when `apps/filecoin-api`, the lockfile, `pnpm-workspace.yaml`, `turbo.json` or the workflow itself changes. Pull requests from forks get no preview, because they can't read the secrets.

When `isPreview` is `true`, `cloudflare.config.ts` binds the same read-only Hyperdrive databases as production and uses separate rate-limit namespaces.

### Setup

Both Workers deploy to the FilOz Cloudflare account, which `accountId` in `cloudflare.config.ts` pins, so `cf` never asks which account to use and CI needs no account secret.

1. Create a Cloudflare API token from the **Edit Cloudflare Workers** template. Scope it to the FilOz account and the `filecoin.cloud` zone.
2. Add it as a repository secret:

   ```bash
   gh secret set CLOUDFLARE_API_TOKEN
   ```
3. Create a Hyperdrive config for each network, put the ids in `HYPERDRIVE` in `cloudflare.config.ts`, and set its cache policy:

   ```bash
   cf hyperdrive create --name fil-api-calibration --origin-scheme postgresql --origin-host <host> --origin-port 5432 --origin-database indexers --origin-user <user> --origin-password <password> --origin-connection-limit 60
   cf hyperdrive edit <id> --caching-disabled=false --caching-max-age 5 --caching-stale-while-revalidate 0
   ```

   Hyperdrive caches read queries for 60 seconds by default and never invalidates them, which would make the indexer status, and every read after a write, up to 75 seconds stale. Both configs cache for 5 seconds with no stale-while-revalidate.
4. Connect `api.filecoin.io` and `mcp.filecoin.io`, whose DNS is on DNSimple, as Cloudflare for SaaS custom hostnames on the `filecoin.cloud` zone. These are one-time dashboard steps, described in [Deployments and domains](../../docs/filecoin/deployments.md#subdomains-of-filecoinio). The deploy token can create the Worker routes but not the custom hostnames.

To deploy manually, run `pnpm turbo run deploy --filter=filecoin-api` (or `pnpm --filter filecoin-api build && pnpm --filter filecoin-api deploy`).

Each network needs its own Hyperdrive binding. Run `pnpm cf-typegen` after changing bindings. A network without a binding returns `503 network_unavailable`.

### Placement

The Worker runs in Frankfurt, set by `placement.region: "gcp:europe-west3"` in `cloudflare.config.ts`. The `cf-placement` response header shows where a request ran, such as `remote-FRA`.

Previews run without placement. Cloudflare documents that Previews inherit top-level placement, but on 2026-10-07 the API stored the Preview deployment with `"placement": {}`, and responses carried no `cf-placement` header. Preview timings therefore do not show production's placement.

Both indexer databases run on Hetzner in Helsinki, and Hyperdrive keeps their connection pool in Frankfurt. Each query travels from the Worker to the pool and from there to Helsinki. The query itself takes about 0.05 ms on Postgres, so network distance makes up nearly all of the database time. A request's first query costs about two round trips to the pool, so a Worker far from Frankfurt pays that distance twice, even though every route runs one query.

We measured this on 2026-10-07 with test Workers sharing production's Hyperdrive configs. An uncached query took this long from each Worker location:

| Worker location                 | Time per query |
| ------------------------------- | -------------- |
| Frankfurt                       | ~30 ms         |
| Amsterdam                       | ~37 ms         |
| London                          | ~45 ms         |
| Helsinki, next to the databases | ~60 ms         |
| Lisbon, with no placement       | ~70 ms         |
| US East                         | ~127 ms        |

From [Globalping](https://globalping.io) probes in ten cities, with uncached reads and no placement, database time grew with distance from Frankfurt, up to 610 ms from Sydney. Pinned to Frankfurt, it stayed between 40 and 65 ms from every city, and median time to first byte about halved outside Europe. Clients close to Frankfurt gain little: from Lisbon, the median rose from 106 to 122 ms.

We rejected the other placement options:

- **Helsinki** (`gcp:europe-north1`) is slower than Frankfurt, because queries go to the Frankfurt pool and back.
- **Smart Placement** (`mode: "smart"`) still ran the Worker at the nearest location 30 minutes after deploy. It needs steady traffic from many locations, and it only picks locations where the Worker already runs.
- **Host probes** (`placement.host` set to the database) also picked Frankfurt, but Cloudflare marks them experimental and they took minutes to settle.

Keep `prepare: true` in `src/db.ts`. With `prepare: false`, each query costs a second round trip: about 130 ms instead of 70 ms from Lisbon.

If the databases move, measure again. A database a few milliseconds from Frankfurt, such as one on Hetzner in Falkenstein or Nuremberg, should cut queries to about 5–10 ms, but we have not measured it.

## Observability and limits

- **Workers Logs and traces** are enabled in `cloudflare.config.ts`. Cloudflare writes one invocation log per request (method, URL, status, CPU and wall time). The app adds no per-request log line; it only logs unexpected errors.
- **Trace spans:** the root span gets `http.route`, `filecoin.network` and `filecoin.db.queries` attributes, and every database query runs in a `db.query` child span with its SQL text and returned row count. Workers tracing only records a `hyperdrive_connect` span for opening the connection, so these spans are the only place query time shows up. `/get/{cid}` adds [its own attributes](../../docs/filecoin/retrieval.md#request-and-responses). Unexpected errors are recorded on the root span.
- **Request ids:** `X-Request-Id` is the Cloudflare Ray ID, the same value as `$metadata.rayId` on every log and span, so one id from a client finds the whole request. Client-sent `X-Request-Id` headers are ignored.
- **Response headers:** `X-Request-Id`, `Server-Timing` with `db` and `total` metrics, and `RateLimit-Policy` on rate-limited routes.
- **Unknown paths:** only `/v1/calibration/...`, `/v1/mainnet/...`, and their unversioned aliases reach the network middleware and API rate limiter. Other paths, such as crawler requests for `/sitemap.xml`, get a plain `404 not_found`. A valid route under an unsupported network, such as `/v1/filecoin/providers`, gets `404 unknown_network`.
- **Rate limits:** [Workers Rate Limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) per client IP, at 120 requests/min for the REST API, `/health`, and the server card, and 120 requests/min for MCP. Every rate-limited response, including `429`, sends the limit in a `RateLimit-Policy` header in the [IETF RateLimit header fields](https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/) format: `"api";q=120;w=60` for the REST API and `/health`, and `"mcp";q=120;w=60` for MCP. Workers Rate Limiting does not report remaining requests, so there is no `RateLimit` header. Over the limit, requests get a `429` with `Retry-After`. The policy values in [`src/middleware/rate-limit.ts`](src/middleware/rate-limit.ts) must match the `simple` limits in `cloudflare.config.ts`.
- **Caching:** data responses carry no `max-age`, so browsers and proxies never serve a stored copy and every request reaches the Worker; `/health` sends `no-store`. Indexed data changes every 30-second epoch, and a cached response would show a write as missing after the indexer had it. Data reads are only cached by Hyperdrive's 5-second query cache (see the setup steps). Responses that do not depend on fresh indexer data keep a `max-age`: `/openapi.json` (`300`) only changes on deploy, the server card (`3600`, with an `ETag`) only changes with a release or `MCP_PUBLIC_URL`, and `/get/{cid}` redirects set [their own](../../docs/filecoin/retrieval.md#request-and-responses). MCP `search_docs` results are cached for an hour, because the docs do not depend on the chain.
