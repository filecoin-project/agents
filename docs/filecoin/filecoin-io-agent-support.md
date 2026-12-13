# Agent discovery on filecoin.io

The [Filecoin home page](https://filecoin.io/) links to [Filecoin for Agents](https://filecoin.io/products/agents), which points readers to the [docs](https://docs.filecoin.io/core-concepts/filecoin-for-agents) and [skills](https://github.com/filecoin-project/filecoin-skills). Agents requesting Markdown still get HTML on both pages. Neither page links directly to the API reference or MCP server.

## Priorities for the filecoin.io team

1. **Check the launch status.** The agents page labels the CLI and MCP server "Coming soon." The [CLI release manifest](https://api.filecoin.io/latest.json) and [MCP server card](https://mcp.filecoin.io/server-card) are live. If both tools are ready to promote, replace those labels with links to the [setup guide](https://docs.filecoin.io/build-on-filecoin/filecoin-for-agents) and [API reference](https://api.filecoin.io/docs). Show the MCP endpoint, `https://mcp.filecoin.io`.
2. **Publish `/llms.txt`.** Explain when to use Filecoin. Link to the [docs index](https://docs.filecoin.io/llms.txt), [OpenAPI document](https://api.filecoin.io/openapi.json), CLI, and skills. Distinguish the Filecoin MCP server for network data from [GitBook's MCP server](filecoin-docs-agent-support.md) for documentation. See the [prototype index](https://poc.filecoin.cloud/llms.txt).
3. **Serve Markdown for content pages.** Start with `/index.md` and `/products/agents.md`. Return `text/markdown` when clients request it on the original URL. Send `Vary: Accept` on both formats. Advertise the Markdown alternate in the HTML `<head>` and HTTP `Link` header. For Markdown requests, return a short `404` linking to the index and sitemap for missing pages. Return `406` if the client accepts none of the available formats.

## What the sites returned

On 2026-12-13 we checked public responses from filecoin.io and the [filecoin-app prototype](../../apps/filecoin-app/README.md#website). We had no access to the filecoin.io source. `www.filecoin.io/blog` redirected to `filecoin.io/blog` with `301`. Both sites allow crawling and link their sitemaps in `robots.txt`.

| Check                                              | filecoin.io                                                | poc.filecoin.cloud                                       |
| -------------------------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------- |
| Home and agents pages with `Accept: text/markdown` | HTML `200`                                                 | Markdown `200`                                           |
| Home page HTML                                     | `Vary` omits `Accept`. Only language alternates in `Link`. | `Vary: Accept` and Markdown alternate in `Link` and HTML |
| Home page with `Accept: application/json`          | HTML `200`                                                 | Markdown `406`                                           |
| Missing page with `Accept: text/markdown`          | HTML `404`                                                 | Markdown `404` with links to the index and sitemap       |
| `/index.md` and the agents page with `.md`         | `404`                                                      | `200`                                                    |
| `/llms.txt` and `/llms-full.txt`                   | `404`                                                      | `200`                                                    |
| Four discovery files below                         | `404`                                                      | `200`                                                    |
| Older MCP card paths                               | `404`                                                      | `308` to `https://mcp.filecoin.io/server-card`           |
| Sitemap                                            | 754 URLs                                                   | 12 content pages and two explorers                       |

The latest stored Is Agentic reports scored [filecoin.io](https://is-agentic.com/scan/filecoin.io) 83 on 2026-11-24 and [poc.filecoin.cloud](https://is-agentic.com/scan/poc.filecoin.cloud) 90 on 2026-11-14. The filecoin.io report found API documentation but couldn't confirm the API itself. We didn't run a new scan.

## Discovery files to publish

Use the [prototype's discovery files](agent-discovery.md#what-the-site-publishes) as examples. All four go under `/.well-known/`.

- `api-catalog` links to the OpenAPI document, API reference, health check, and MCP endpoint in an [RFC 9727](https://www.rfc-editor.org/rfc/rfc9727) linkset.
- `ai-catalog.json` points `urn:air:filecoin.io:mcp:mcp` to the [existing server card](https://mcp.filecoin.io/server-card). The API Worker maintains the card.
- `agent-skills/index.json` lists the skills available from this domain. Publish the referenced skill files alongside it.
- `integrations.json` declares the REST API, MCP server, and CLI. Listing the server in `npx add-mcp find filecoin` requires a [separate publication step](agent-discovery.md#registry-and-search-listings).

## Questions for the filecoin.io team

- Where do agents arrive first, filecoin.io or docs.filecoin.io? Which discovery files should both hosts serve?
- Can the site respond to `Accept: text/markdown` directly? Can the CMS supply Markdown, or would the site need to convert rendered HTML?

## How to reproduce

Run with Bash, `curl`, and `jq`. The agents pages are `/products/agents` on filecoin.io and `/agents` on the prototype.

```bash
curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' https://www.filecoin.io/blog

for host in filecoin.io poc.filecoin.cloud; do
	base="https://$host"
	agents=/agents
	if [ "$host" = filecoin.io ]; then agents=/products/agents; fi

	# Keep redirects visible.
	for path in /llms.txt /llms-full.txt /index.md "$agents.md" \
		/.well-known/api-catalog /.well-known/ai-catalog.json \
		/.well-known/integrations.json /.well-known/agent-skills/index.json \
		/.well-known/mcp/server-card.json /.well-known/mcp-server-card; do
		curl -sS -o /dev/null -w "$host$path %{http_code} %{content_type} %{redirect_url}\n" "$base$path"
	done

	for type in text/html text/markdown application/json; do
		echo "$host/ $type"
		curl -sS -D - -o /dev/null -H "Accept: $type" "$base/" | grep -iE '^(HTTP/|content-type:|vary:|link:)'
	done
	for path in "$agents" /nope; do
		curl -sS -H 'Accept: text/markdown' -o /dev/null -w "$host$path %{http_code} %{content_type}\n" "$base$path"
	done
	curl -fsS "$base/robots.txt"
	curl -fsS "$base/sitemap.xml" | grep -o '<loc>' | wc -l

	# Read the stored report without starting a scan.
	curl -fsS "https://is-agentic.com/api/v1/report?url=https%3A%2F%2F$host" | jq '{scanned_at, score}'
done
```
