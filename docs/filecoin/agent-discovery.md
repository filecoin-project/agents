# Agent discovery

Start at [poc.filecoin.cloud/llms.txt](https://poc.filecoin.cloud/llms.txt) for the docs, [api.filecoin.io/openapi.json](https://api.filecoin.io/openapi.json) for REST, or [mcp.filecoin.io/server-card](https://mcp.filecoin.io/server-card) for MCP. The site publishes the links. The API Worker generates the OpenAPI document and the MCP server card.

## The hosts

| Host                                                   | What agents can discover                                                                                                                    |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| [poc.filecoin.cloud](https://poc.filecoin.cloud)       | [filecoin-app](../../apps/filecoin-app/README.md#website) publishes Markdown, catalogs, the CLI skill, and browser tools.                   |
| [api.filecoin.io](https://api.filecoin.io/)            | [filecoin-api](../../apps/filecoin-api/README.md#routes) serves REST, the API reference, MCP at `/mcp`, and its card at `/mcp/server-card`. |
| [mcp.filecoin.io](https://mcp.filecoin.io/server-card) | The same Worker serves MCP at `/` and the card at `/server-card`.                                                                           |
| [filecoin.io](filecoin-io-agent-support.md)            | `www.filecoin.io` redirects to the main site. The web team decides which discovery files to publish.                                        |
| [docs.filecoin.io](filecoin-docs-agent-support.md)     | The docs team uses GitBook, which publishes its own docs MCP server, card, and AI Catalog.                                                  |

`api.filecoin.cloud` and `mcp.filecoin.cloud` serve the same routes as their `.io` counterparts. The site advertises the `.io` URLs and uses `api.filecoin.cloud` for [server-side requests](deployments.md#same-zone-fetches).

## What the site publishes

The [site routes](../../apps/filecoin-app/src/lib/site/content.server.ts) use the [page list](../../apps/filecoin-app/src/lib/site/pages.ts) and the configured API and MCP URLs. Vite builds the skills index separately.

| Path on `poc.filecoin.cloud`                                                                             | Contents                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`/llms.txt`](https://poc.filecoin.cloud/llms.txt)                                                       | Setup instructions for shell, browser, and chat agents. Links to the Markdown pages, OpenAPI document, MCP endpoint and card, AI Catalog, npm packages, and skill.                                                                          |
| [`/llms-full.txt`](https://poc.filecoin.cloud/llms-full.txt)                                             | The same index followed by the full text of each page.                                                                                                                                                                                      |
| [`/.well-known/api-catalog`](https://poc.filecoin.cloud/.well-known/api-catalog)                         | An [RFC 9727](https://www.rfc-editor.org/rfc/rfc9727) linkset anchored at `https://api.filecoin.io/`. It links `/openapi.json` as `service-desc`, `/docs` as `service-doc`, `/health` as `status`, and `https://mcp.filecoin.io` as `item`. |
| [`/.well-known/integrations.json`](https://poc.filecoin.cloud/.well-known/integrations.json)             | A [version 3 declaration](https://integrations.sh/publishing/) for the public REST API, the public MCP server (`filecoin-mcp`), and the `filecoin` CLI. It describes session key setup for storage operations.                              |
| [`/.well-known/ai-catalog.json`](https://poc.filecoin.cloud/.well-known/ai-catalog.json)                 | An [AI Catalog](https://ai-catalog.io) with one entry. `urn:air:filecoin.io:mcp:mcp` points to the MCP server card. The card supplies the title, description, and version.                                                                  |
| [`/.well-known/agent-skills/index.json`](https://poc.filecoin.cloud/.well-known/agent-skills/index.json) | The [Vite plugin](../../apps/filecoin-app/vite.config.ts) builds the [skills index](https://github.com/cloudflare/agent-skills-discovery-rfc) from the [plugin skills](../../plugins/filecoin/skills).                                      |
| [`/robots.txt`](https://poc.filecoin.cloud/robots.txt)                                                   | Allows all crawlers and links the sitemap.                                                                                                                                                                                                  |
| [`/sitemap.xml`](https://poc.filecoin.cloud/sitemap.xml)                                                 | Lists every content page plus the mainnet and calibration explorer home pages.                                                                                                                                                              |

### Markdown versions of pages

The landing page, docs, and agent guides support Markdown. Append `.md` to a path, use `/index.md` for `/`, or send `Accept: text/markdown`. Both formats send `Vary: Accept`. HTML advertises the Markdown URL in a `Link` header and a `<link>` element.

When a request accepts only Markdown, an existing HTML-only page such as `/mainnet` returns `406`. A missing page returns `404`. Both [Markdown responses](../../apps/filecoin-app/src/lib/site/markdown-errors.ts) link to pages the agent can read. Appending `.md` to an explorer or dashboard path doesn't create a Markdown version.

Content pages also publish canonical URLs and Open Graph tags. The landing page adds `SoftwareApplication` JSON-LD with a `sameAs` link to the GitHub repository.

### WebMCP

In [browsers with WebMCP](../../apps/filecoin-app/README.md#webmcp), every page registers `prepare_setup_request` and five tools to read accounts, data sets, pieces, and session keys. Only `/dashboard/setup` adds `get_setup_status`. The wallet owner approves the request. [Issue #8](https://github.com/filecoin-project/agents/issues/8) records the browser tests.

The [origin-trial token](../../apps/filecoin-app/src/start.ts) expires on 2027-03-30. Renew it before then or remove it when the trial ends.

## What the API Worker publishes

### MCP server card

Both [`mcp.filecoin.io/server-card`](https://mcp.filecoin.io/server-card) and [`api.filecoin.io/mcp/server-card`](https://api.filecoin.io/mcp/server-card) serve the [same card](../../apps/filecoin-api/src/server-card.ts) next to the endpoint, as described in [SEP-2127](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/seps/2127-mcp-server-cards.md). The card and `serverInfo` share the name `io.filecoin/mcp`, the title `Filecoin`, the version, and the PNG and SVG icons. Production cards advertise `https://mcp.filecoin.io` through `MCP_PUBLIC_URL`.

The response uses `application/mcp-server-card+json`, `max-age=3600`, and an `ETag`. Both hosts also serve the card at `/.well-known/mcp/server-card.json` and `/.well-known/mcp-server-card` for older clients. On `poc.filecoin.cloud` those paths [redirect](../../apps/filecoin-app/src/lib/site/discovery.ts) to the MCP host's card with `308` and `Access-Control-Allow-Origin: *`.

### OpenAPI document

The [API root](https://api.filecoin.io/) links the [OpenAPI 3.1 document](https://api.filecoin.io/openapi.json) and [reference](https://api.filecoin.io/docs) in JSON and through the [`service-desc` and `service-doc` relations](https://www.rfc-editor.org/rfc/rfc8631). The document lists `/v1/{network}/…` and `/get/{cid}`. Older `/{network}/…` aliases still work but stay out of OpenAPI.

Under the [deprecation policy](../../apps/filecoin-api/README.md#versioning-and-deprecation), v1 and its aliases stay available for at least six months after v2 ships. During that period, responses include `Deprecation`, `Sunset`, and a `deprecation` link. No route is deprecated today.

### `RateLimit-Policy`

The [rate limiter](../../apps/filecoin-api/src/middleware/rate-limit.ts) applies two independent limits per client IP. Each allows 120 requests per minute.

| Header value       | Requests                                                                                                             |
| ------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `"api";q=120;w=60` | Network data and aliases, retrieval, `/health`, `/install`, `/latest.json`, and every server card path on the Worker |
| `"mcp";q=120;w=60` | MCP `POST` requests on either host                                                                                   |

A `429` response includes the policy and `Retry-After: 60`. The Worker has no remaining request count to send in `RateLimit`.

## What's missing

### Registry and search listings

The site already links the MCP endpoint. Each directory has a separate publication step. We checked these listings on 2026-12-13.

- The **[official MCP registry](https://registry.modelcontextprotocol.io/v0.1/servers?search=io.filecoin%2Fmcp)** returned no match for `io.filecoin/mcp`. The card's `websiteUrl` and icons still use `poc.filecoin.cloud`. Confirm a production page for the card and registry entry ([#162](https://github.com/filecoin-project/agents/issues/162)). Coordinate proof of `filecoin.io` ownership through a DNS TXT record or `/.well-known/mcp-registry-auth`. Publish a remote-only `server.json` from the card metadata on each release ([#75](https://github.com/filecoin-project/agents/issues/75)).
- **[integrations.sh](https://integrations.sh/api/poc.filecoin.cloud/detect)** found MCP through the API catalog's `item` link. The [stored listing](https://integrations.sh/api/poc.filecoin.cloud/discovery) returned `404` and the [default add-mcp search](https://add-mcp.com/registry/api/v1/servers?search=filecoin) returned no servers. Map the site on integrations.sh and verify `npx add-mcp find filecoin` after the registry refresh ([#10](https://github.com/filecoin-project/agents/issues/10)).

### Site follow-ups

| Area                       | Work                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API discovery              | Find out why Is Agentic misses the API. Consider a `service-desc` link in the site's HTML ([#56](https://github.com/filecoin-project/agents/issues/56)).                                                                                                                                                                                                                                                         |
| Agentic Resource Discovery | Decide whether to share one entry across [AI Catalog](https://github.com/Agent-Card/ai-catalog/blob/main/specification/ai-catalog.md) and [ARD](https://agenticresourcediscovery.org/spec/). ARD v0.91 expects `/.well-known/ard.json` and an entry-level `displayName`. The site sets only `host.displayName`. Consider representative queries ([#121](https://github.com/filecoin-project/agents/issues/121)). |
| Markdown                   | Add [explorer pages](https://github.com/filecoin-project/agents/issues/123) and [frontmatter](https://github.com/filecoin-project/agents/issues/124) with the title, description, and canonical URL.                                                                                                                                                                                                             |
| WebMCP                     | Call `document.modelContext.registerTool` directly so scanners can trace registration ([#122](https://github.com/filecoin-project/agents/issues/122)). Add a tool to [verify a file against its PieceCID](README.md#follow-up-work).                                                                                                                                                                             |
| npm                        | Link the CLI and API client back to the site. Their homepages point to GitHub ([#125](https://github.com/filecoin-project/agents/issues/125)).                                                                                                                                                                                                                                                                   |
| Site identity              | Add `Organization` JSON-LD and About, Contact, Privacy, and Pricing pages ([#62](https://github.com/filecoin-project/agents/issues/62)).                                                                                                                                                                                                                                                                         |
| Crawler policy             | Choose a [Content-Signal](https://contentsignals.org) policy for search, AI input, and training before adding it to `robots.txt` ([#107](https://github.com/filecoin-project/agents/issues/107)).                                                                                                                                                                                                                |

The [filecoin.io review](filecoin-io-agent-support.md) recommends pointing its AI Catalog at the same card and adding Markdown, `llms.txt`, the API catalog, `integrations.json`, and a skills index. The [docs.filecoin.io review](filecoin-docs-agent-support.md) asks GitBook to send `Vary: Accept` and `Link` on HTML responses and return `404` for missing Markdown pages.

## What ora reports

On 2026-11-14, [ora](https://ora.ai/score/poc.filecoin.cloud) scored the site 63/100 (38 passes, 30 failures, and 9 warnings). The older `ax` CLI 0.10.3 reported 61. The scan missed the server card. Rescan to see whether shortening the description in filecoin-api 0.7.2 fixed detection ([#120](https://github.com/filecoin-project/agents/issues/120)). On 2026-11-24, the card's required `$schema` URL returned `404` even though the card passed the [extension schema](https://github.com/modelcontextprotocol/experimental-ext-server-card/blob/main/schema.json).

The [site follow-ups](#site-follow-ups) cover the other actionable findings. Some checks fall outside the project or still need a decision.

- The REST API and MCP server allow public reads. The project runs no OAuth or OpenID Connect server. Wallet owners approve CLI session keys on chain.
- The project has no A2A agent, crawler that uses Web Bot Auth, or legacy ChatGPT plugin manifest.
- Decide whether to support [auth.md](https://github.com/workos/auth.md), NLWeb, trust manifests, skills.sh and ChatGPT listings, Markdown for bot user agents, per-section `llms.txt` files, a sandbox, and public agent configuration files.

## Reproduce the checks

Run these checks in Bash with `curl` and `jq`. The last two commands use `npx`.

```bash
# Discovery files on every host
for h in poc.filecoin.cloud api.filecoin.io mcp.filecoin.io filecoin.io docs.filecoin.io; do
	for p in /llms.txt /llms-full.txt /index.md /robots.txt /sitemap.xml /openapi.json /server-card /mcp/server-card \
		/.well-known/api-catalog /.well-known/integrations.json /.well-known/mcp/server-card.json \
		/.well-known/mcp-server-card /.well-known/ai-catalog.json /.well-known/ard.json /.well-known/agent-skills/index.json \
		/.well-known/oauth-protected-resource /.well-known/agent-card.json; do
		curl -sS -o /dev/null -w "$h$p %{http_code} %{content_type}\n" "https://$h$p"
	done
done

# The MCP server card and its headers
curl -sSI https://mcp.filecoin.io/server-card | grep -iE "^(content-type|cache-control|etag|ratelimit-policy):"
curl -sS https://mcp.filecoin.io/server-card | jq '., (.description | length)'

# The name the MCP server reports after a client connects
curl -sS -X POST https://mcp.filecoin.io \
	-H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
	-d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'

# Markdown negotiation, Vary, and Link headers
for u in https://poc.filecoin.cloud/ https://filecoin.io/ https://docs.filecoin.io/getting-started/what-is-filecoin; do
	curl -sSI -H "Accept: text/markdown" "$u" | grep -iE "^(content-type|vary|link):"
done

# A content page, an HTML-only page, and a missing page should return 200, 406, and 404
for page in /docs/cli /mainnet /missing-page; do
	curl -sS -H 'Accept: text/markdown' -o /dev/null -w "$page %{http_code} %{content_type}\n" "https://poc.filecoin.cloud$page"
done
curl -sSI -H 'Accept: text/html' https://poc.filecoin.cloud/docs/cli | grep -iE '^(vary|link):'
curl -sS https://poc.filecoin.cloud/sitemap.xml | grep '<loc>'

# API links and documented paths
curl -sSI https://api.filecoin.io/ | grep -i "^link:"
curl -sS https://api.filecoin.io/openapi.json | jq -r '.paths | keys[]'

# Rate-limit policy
curl -sSI https://api.filecoin.io/health | grep -i ratelimit-policy

# MCP registry and integrations.sh listings
curl -sS 'https://registry.modelcontextprotocol.io/v0.1/servers?search=io.filecoin%2Fmcp'
curl -sS https://integrations.sh/api/poc.filecoin.cloud/detect | jq '.found, .mcp'
curl -sS https://integrations.sh/api/poc.filecoin.cloud/discovery

# Check the default add-mcp search after publication
npx add-mcp find filecoin

# ora's scan
npx ax audit poc.filecoin.cloud --force
```
