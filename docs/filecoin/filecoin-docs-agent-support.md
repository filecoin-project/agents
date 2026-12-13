# Agent support on docs.filecoin.io

Use [`/llms.txt`](https://docs.filecoin.io/llms.txt) to find pages and [`/welcome.md`](https://docs.filecoin.io/welcome.md) for the home page. On 2026-12-13, `/index.md` redirected to the encryption guide. We checked public responses and GitBook's documentation without access to the site's settings.

## Priorities for the docs team

1. Check `/index` and `/index.md` under [Settings → Redirects](https://gitbook.com/docs/publish/site-redirects). The first returned `307` to `/build-on-filecoin/advanced/encryption`, the second to its `.md` version. Check automatic redirects from moved pages too.
2. Keep **Page actions** on and **Connect with MCP server** under **Enabled actions** in [Customize → Configure → Page actions](https://gitbook.com/docs/ai-for-your-readers/mcp-servers-for-published-docs). Disabling either makes `/~gitbook/mcp` return `404`.
3. Review [Agents & MCP analytics](https://gitbook.com/docs/analytics/insights/agents-and-mcp) for popular pages, search queries, and tool calls. Confirm where `sendFeedback` reports arrive. Ask GitBook about the response issues below before adding a proxy.

## What works today

| Feature       | Observed behavior                                                                                                                                                                                                                                                                        |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Indexes       | `/llms.txt` links to Markdown pages and [section indexes](https://docs.filecoin.io/getting-started/llms.txt). [`/llms-full.txt`](https://docs.filecoin.io/llms-full.txt) combines the text.                                                                                              |
| Markdown      | [What is Filecoin](https://docs.filecoin.io/getting-started/what-is-filecoin.md) returned identical bytes with the `.md` suffix and with `Accept: text/markdown` on the page URL. The HTML includes a Markdown alternate, canonical URL, Open Graph tags, and `Article` JSON-LD.         |
| Crawlers      | [`/robots.txt`](https://docs.filecoin.io/robots.txt) allows crawling, permits search, AI input, and training through `Content-Signal`, and links [`/sitemap.xml`](https://docs.filecoin.io/sitemap.xml).                                                                                 |
| MCP discovery | The [AI Catalog](https://docs.filecoin.io/.well-known/ai-catalog.json) points to the [server card](https://docs.filecoin.io/~gitbook/mcp/server-card). GitBook also serves the card at [`/.well-known/mcp/server-card.json`](https://docs.filecoin.io/.well-known/mcp/server-card.json). |

GitBook's Streamable HTTP endpoint at `https://docs.filecoin.io/~gitbook/mcp` lists `searchDocumentation`, `getPage`, `askQuestion`, and `sendFeedback`. The sample page loads GitBook's [WebMCP component](https://gitbook.com/docs/ai-for-your-readers/mcp-servers-for-published-docs#webmcp). GitBook exposes the same tools in supporting browsers except `askQuestion`.

The index and Markdown pages advertise `?ask=<question>&goal=<goal>` again. The index names `/index.md` for this request. We verified the instructions and tool list without requesting an AI answer or submitting feedback. The redirect's effect on queries is unknown.

Filecoin's [`search_docs`](../../apps/filecoin-api/src/mcp/docs-search.ts) calls `searchDocumentation`. Both returned results for `filecoin for agents`. If GitBook's MCP endpoint goes offline, uncached searches fail with `docs_unavailable`. The [cache](../../apps/filecoin-api/src/swr-cache.ts) refreshes results on the next request after one hour and can serve them for up to 24 hours.

## Issues found

We compared the home page, [What is Filecoin](https://docs.filecoin.io/getting-started/what-is-filecoin), and [Filecoin for Agents](https://docs.filecoin.io/build-on-filecoin/filecoin-for-agents) with [filecoin-app's Markdown responses](../../apps/filecoin-app/README.md#website).

- **Caching.** Only Markdown responses included `Accept` in `Vary`. A shared cache could return HTML to a Markdown client. Prefer explicit `.md` URLs.
- **Discovery.** The HTTP `Link` header pointed to `/llms.txt` with `rel="describedby"`. Finding the page's Markdown alternate required parsing HTML.
- **Status codes.** A missing page returned `404` as HTML and `200` with a "Page Not Found" body as Markdown. Check the body before indexing a page. All three existing pages returned HTML with `200` for `Accept: application/json`.

Under `/.well-known/`, GitBook returned `404` for `api-catalog`, `integrations.json`, `agent-skills/index.json`, and the older `mcp-server-card` alias. The [prototype site](agent-discovery.md) already advertises the API, MCP server, and CLI skill. Add those files here only if clients need to discover them from the docs domain.

## Questions for GitBook

- Can HTML responses include `Accept` in `Vary` and a `Link` header for the Markdown alternate?
- Can missing Markdown pages return `404` with the suggested pages intact?
- Can GitBook also serve the MCP card at `/.well-known/mcp-server-card`?
- Can [site redirects](https://gitbook.com/docs/publish/site-redirects) use `/.well-known/` source paths? Redirects help only clients that follow them and cannot change response headers.
- Can a Worker rewrite responses across the entire docs hostname? GitBook documents [proxied Cloudflare domains](https://gitbook.com/docs/publish/custom-domain) and a [Worker for subdirectories](https://gitbook.com/docs/publish/custom-domain/setting-a-custom-subdirectory/configuring-a-subdirectory-with-cloudflare). The current DNSimple CNAME points directly to GitBook. Routing through Cloudflare would require [DNS and routing changes](deployments.md#subdomains-of-filecoinio).

## How to reproduce

Run these checks in Bash with `curl`, `jq`, and `dig`. The MCP request lists tools without calling them.

```bash
D=https://docs.filecoin.io
page=/getting-started/what-is-filecoin

# Indexes, sitemaps, redirects, and discovery files
for p in llms.txt llms-full.txt sitemap.xml sitemap-pages.xml sitemap.md robots.txt \
	welcome.md index index.md '~gitbook/mcp/server-card' \
	.well-known/{api-catalog,integrations.json,mcp/server-card.json,mcp-server-card,ai-catalog.json,agent-skills/index.json}; do
	curl -sS -o /dev/null -w "$p %{http_code} %{size_download} %{redirect_url}\n" "$D/$p"
done
curl -fsS "$D/robots.txt"
curl -fsS "$D/llms.txt" | grep -Ec '^[[:space:]]*- \[.*\]\(https://docs.filecoin.io/[^)]*\.md\)'

# Compare GET responses, including missing pages
for p in / "$page" /build-on-filecoin/filecoin-for-agents /nope; do
	for type in text/html text/markdown application/json; do
		echo "$p $type"
		curl -sS -D - -o /dev/null -H "Accept: $type" "$D$p" |
			grep -iE '^(HTTP/|content-type:|vary:|link:)'
	done
done
curl -sS "$D/nope.md" -w '\n%{http_code}\n' | sed -n '1p;$p'
diff <(curl -fsS "$D$page.md") <(curl -fsS -H 'Accept: text/markdown' "$D$page")
curl -fsS "$D$page.md" | grep -F '?ask='
# Optional AI query. This can use GitBook AI credits.
# curl -sS -i "$D$page.md?ask=what%20is%20filecoin&goal=learn"
curl -fsS "$D$page" | grep -oE 'WebMCP|mcpURL[^,]{0,30}|application/ld\+json|<link [^>]*text/markdown[^>]*>' | sort -u

# MCP tools over Streamable HTTP
curl -fsS "$D/~gitbook/mcp" \
	-H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
	-d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' |
	sed -e '/^event:/d' -e 's/^data: *//' | jq -r '.result.tools[].name'

dig +short CNAME docs.filecoin.io
dig +short NS filecoin.io
```
