# filecoin-app

A React app for Filecoin, built with [TanStack Start](https://tanstack.com/start) and rendered on a Cloudflare Worker. It has four parts:

- **Website** (`/`, `/docs`, `/agents`): the landing page and the docs, which include the Agents pages. See [Website](#website).

- **Explorer** (`/mainnet`, `/calibration`): public pages for data sets, pieces, storage providers, Filecoin Pay rails and settlements, session keys, and per-address views. All data comes from [filecoin-api](../filecoin-api). The Worker renders these pages on the server.
- **Dashboard** (`/dashboard`): gated on a connected wallet, and rendered only in the browser. Manage your Filecoin Pay account (deposit, withdraw), the Warm Storage (FWSS) operator approval, data sets (create, terminate, delete pieces), uploads, rails (settle) and session keys (generate, authorize, revoke, sign with them).
- **Setup page** (`/dashboard/setup`): reviews a request from a [setup link](#setup-links) or an agent to authorize a session key, approve Warm Storage and fund Filecoin Pay, with each step's status read from the chain.

Built with:

- [TanStack Start](https://tanstack.com/start) on [Cloudflare Workers](https://developers.cloudflare.com/workers/framework-guides/web-apps/tanstack-start/)
- [TanStack Router](https://tanstack.com/router), [Query](https://tanstack.com/query), [Table](https://tanstack.com/table) and [Form](https://tanstack.com/form)
- [shadcn/ui](https://ui.shadcn.com) (preset `beEhf1ou`: Base UI, luma style, Inter, lucide) recoloured with the Filecoin brand ramp (`#0090FF` is `brand-700`), with the [command menu](https://ui.shadcn.com/docs/components/base/command) (`⌘K` or `/` from any page) and the [sidebar](https://ui.shadcn.com/blocks/sidebar) for the dashboard
- [wagmi](https://wagmi.sh) and [viem](https://viem.sh) with EIP-6963 injected wallets
- [`@filoz/synapse-core`](https://github.com/FilOzone/synapse-sdk/tree/master/packages/synapse-core) and [`@filoz/synapse-react`](https://github.com/FilOzone/synapse-sdk/tree/master/packages/synapse-react). The app never imports `@filoz/synapse-sdk`.

## Layout

| Path                | Contents                                                                                                                                                      |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/routes`        | File-based routes. `__root.tsx` is the HTML document, `$network/*` is the explorer, and `dashboard/*` is the wallet dashboard                                 |
| `src/router.tsx`    | Router factory. Start creates a router and a query client for each request                                                                                    |
| `src/start.ts`      | Request middleware that adds the security and WebMCP origin-trial headers, and serves site pages as Markdown                                                  |
| `src/content`       | Markdown for the website's pages                                                                                                                              |
| `src/lib/site`      | Page list, Markdown rendering, content negotiation, and the agent discovery files                                                                             |
| `src/lib/api`       | The filecoin-api client from [`@filecoin-project/api-client`](../../packages/filecoin-api-client/README.md), set to `env.filApiFetchUrl`, and query factories |
| `src/hooks-synapse` | Hooks missing from `@filoz/synapse-react`, kept here until they move upstream. See [its README](src/hooks-synapse/README.md)                                  |
| `src/components/ui` | shadcn components                                                                                                                                             |
| `public/_headers`   | Headers for static assets, which skip the Worker: immutable caching for `/assets/*`, and CORS and content types for the agent skills                          |
| `test`              | Vitest tests for the pure `src/lib` modules                                                                                                                   |

## Development

From the repository root, build the workspace libraries and start the dev server.

```bash
bun run turbo run dev --filter=filecoin-app
```

The dev server runs the app in workerd through the [Cloudflare Vite plugin](https://developers.cloudflare.com/workers/vite-plugin/), as in production.

The app advertises `https://api.filecoin.io`, but its API client calls `https://api.filecoin.cloud` by default, because the explorer's server renders run on the `filecoin.cloud` zone ([Same-zone fetches](../../docs/filecoin/deployments.md#same-zone-fetches)). Set `VITE_FILECOIN_API_URL` to point both elsewhere, for example a local `cf dev` of filecoin-api (see `.env.example`). `VITE_FILECOIN_MCP_URL` sets the MCP server URL that the site advertises, and defaults to `https://mcp.filecoin.io`, or to the API URL plus `/mcp` when only `VITE_FILECOIN_API_URL` is set. `VITE_SITE_URL` sets the site origin used in canonical and Open Graph URLs, and defaults to `https://poc.filecoin.cloud`.

Scripts:

- `bun run test` runs Vitest in Node.js over `test/**/*.test.ts`.
- `bun run typecheck` and `bun run lint`

Session keys created in the dashboard are stored in the browser's `localStorage`, scoped by chain and wallet. They sign Warm Storage operations (create data set, add pieces, schedule piece removals, terminate service). They cannot withdraw or transfer funds, but they can spend the Filecoin Pay deposit on storage fees and lockups until they expire or you revoke them. The "Sign storage actions with" choice in the dashboard account menu (bottom of the sidebar) chooses whether those operations use the session key or the wallet. The wallet is used whenever the key lacks the needed permission.

### Server rendering

Any module can run in the Worker as well as in the browser:

- Use browser APIs such as `window`, `localStorage`, and `navigator` only in effects, in event handlers, or under `/dashboard`, which sets `ssr: false`.
- The server cannot know the visitor's time zone, locale, platform, or clock. `LocalTime` in `src/components/local-time.tsx` formats timestamps in UTC until the page hydrates, then in local time. Render other values that depend on the browser after hydration with `useHydrated`, or React reports a hydration mismatch.
- Loaders run on the server for the first request and in the browser after that. `@tanstack/react-router-ssr-query` sends the queries fetched during server rendering to the browser with the page. It streams a query that is still pending when the server renders, and that data can reach the browser before the page hydrates. The browser then renders rows where the server HTML has a skeleton, and React reports error #418. To prefetch a table without blocking client-side navigation, wrap the prefetch in `awaitOnServer` from `src/lib/server-prefetch.ts`. The loader then waits for the table on the server only.
- The server renders the dark theme. An inline script in `<head>` applies a stored light theme before the first paint.

## Website

The landing page at `/` is a React page. The docs under `/docs` and `/agents` render Markdown from `src/content` on the server, with [marked](https://marked.js.org).

`src/lib/site/pages.ts` lists the pages. `DOC_NAV` is the docs navigation: Getting started, CLI with Retrieve and verify under it, Agents with its subpages, API, and Web app. Pages that other pages link to but the navigation leaves out, such as the agent setup guide, go in `UNLISTED_PAGES`. `MOVED_PAGES` redirects the old path of a page that moved, with a `308` for both the HTML and the Markdown.

A page can show some of its Markdown as components, between a pair of comments such as `<!-- tabs -->` and `<!-- /tabs -->`. The Markdown version keeps the source, so it reads the same without them:

| Comment   | Markdown inside                        | Shows as                                                                      |
| --------- | -------------------------------------- | ----------------------------------------------------------------------------- |
| `tabs`    | `###` headings and what follows each   | A tab for each heading, with code blocks in a terminal that has a copy button |
| `install` | A code block, then a list of links     | A value to copy, and a button for each link                                   |
| `prompt`  | A code block                           | A prompt to paste into an agent, with a button that copies it                 |
| `cards`   | A list of `[title](link): description` | A card for each item                                                          |

Getting started has the prompt that sets up an agent. The prompt sends the agent to the setup guide at `/agents/setup.md`, which takes it through the install, the key's approval, and the account check.

The MCP page uses an `install` block for the MCP server's URL and its install links for [Claude](https://claude.com/docs/connectors/building/directory-vs-custom), [Cursor](https://cursor.com/docs/mcp/install-links), and [VS Code](https://code.visualstudio.com/api/extension-guides/ai/mcp). The links encode the URL, so `test/site.test.ts` checks that they match it.

The Markdown files are edited copies of the READMEs, written for people who use `filecoin`, not for contributors. When a user-facing behavior changes, update both. Nothing from `docs/` is published.

Every page in `src/lib/site/pages.ts` also serves its Markdown:

- at `<path>.md`, such as `/docs/cli.md`, and `/index.md` for the landing page.
- at its own path when the request's `Accept` header names `text/markdown` at least as high as `text/html`. A browser's `*/*` still gets HTML.

The HTML responses send `Vary: Accept` and a `Link` header to the Markdown version.

Other pages have no Markdown version. TanStack Start answers a request that accepts neither `text/html` nor `*/*` with a JSON `406`, so `src/server.ts` wraps its handler with `src/lib/site/markdown-errors.ts`. The wrapper renders the page as HTML to learn whether it exists, then answers in Markdown: `404` with links to `llms.txt` and the sitemap when no page matches, or `406` when the page exists only as HTML. Redirects and errors pass through.

Site pages set a canonical URL and Open Graph tags, and the root route adds the site-wide ones, including the social image at `public/og.png`. `public/icon-192.png` is a PNG of `public/favicon.svg`, for filecoin-api's MCP server icons. The landing page also describes Filecoin for Agents as a schema.org `SoftwareApplication` in JSON-LD. These absolute URLs come from `VITE_SITE_URL`.

Server routes serve the files that agents use to discover the site:

| Path                                                                                   | Contents                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/llms.txt`, `/llms-full.txt`                                                          | An [llms.txt](https://llmstxt.org) index of the site with a short summary and the way in for each kind of agent, and every page in one file. Its Optional section links the OpenAPI document, filecoin-api's MCP server card, the AI Catalog, the `filecoin` CLI and `@filecoin-project/api-client` on npm, and the agent skill                                                                                      |
| `/.well-known/api-catalog`                                                             | An [RFC 9727](https://www.rfc-editor.org/rfc/rfc9727) linkset to filecoin-api's OpenAPI document, reference, and health check, with its MCP server as an `item`. `HEAD` returns the `api-catalog` link relation                                                                                                                                                                                                      |
| `/.well-known/integrations.json`                                                       | The [integrations.sh](https://integrations.sh/publishing/) owner declaration: filecoin-api's REST API and MCP server, which need no credentials, and the `filecoin` CLI with its session key                                                                                                                                                                                                                         |
| `/.well-known/ai-catalog.json`                                                         | An [AI Catalog](https://ai-catalog.io) that lists filecoin-api's MCP server card at `<MCP URL>/server-card`, as `urn:air:filecoin.io:mcp:mcp`. The [server card discovery](https://github.com/modelcontextprotocol/experimental-ext-server-card/blob/main/docs/discovery.md#ai-catalog) of [SEP-2127](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/seps/2127-mcp-server-cards.md) reads it |
| `/.well-known/mcp/server-card.json`, `/.well-known/mcp-server-card`                    | A `308` redirect to filecoin-api's MCP server card at `<MCP URL>/server-card`. Older SEP-2127 drafts used these paths, and scanners still check them                                                                                                                                                                                                                                                                 |
| `/.well-known/agent-skills/index.json`                                                 | The [agent skills discovery](https://github.com/cloudflare/agent-skills-discovery-rfc) index of the [filecoin plugin](../../plugins/filecoin/README.md)'s `skills/` directory                                                                                                                                                                                                                                        |
| `/.well-known/agent-skills/<name>/SKILL.md`, `/.well-known/agent-skills/<name>.tar.gz` | Each skill: a lone `SKILL.md`, or an archive of a skill with more files                                                                                                                                                                                                                                                                                                                                              |
| `/sitemap.xml`                                                                         | The site pages and each network's explorer                                                                                                                                                                                                                                                                                                                                                                           |
| `/robots.txt`                                                                          | Allows every crawler and links the sitemap                                                                                                                                                                                                                                                                                                                                                                           |

[`@hugomrdias/vite-plugin-agent-skills`](https://github.com/hugomrdias/agents/blob/main/packages/vite-plugin-agent-skills/README.md) writes the agent skills files into the client build at build time, so Workers static assets serves them and `public/_headers` sets their headers. The dev server serves them from memory. The API URLs in these files come from `VITE_FILECOIN_API_URL`.

## Setup links

Set `FILECOIN_CONSOLE_URL=https://poc.filecoin.cloud` to open the CLI's [Filecoin Pay console](https://pay.filecoin.cloud/console) links in the app. Use the origin without a path. The default CLI destination remains `https://pay.filecoin.cloud`.

- `/console` opens the dashboard.
- `/console/setup` opens `/dashboard/setup` for login, encryption Grants, or funding. Browser agents can also open this page with `prepare_setup_request`.
- `/console/session-keys?revoke=<address>&network=<network>` opens a review of that key's active permissions. Check the address and network before you click **Revoke**.

The setup page follows the [Pay console contract](https://github.com/FilOzone/filecoin-pay-explorer/blob/main/apps/explorer/src/utils/setupLink.ts) used by the [CLI](../../docs/filecoin/architecture.md#login). It polls the chain for approvals and balances. Review each step before you sign.

1. **Authorize a session key**, when the link requests scopes. The form starts from the link's name, scopes and days. The owner can change the name and expiry or drop scopes, but cannot add a scope the link did not ask for. Once every scope is live, the step shows when the grant expires.
2. **Approve Warm Storage** without spending limits. When the funds step needs a deposit the wallet can cover, one transaction approves and deposits (synapse-core's `fund`). With `approval=unlimited`, an approval with limits reads "Approved with limits": the step shows each limit beside what the tool needs and offers a confirmed Remove spending limits step. An existing approval is never replaced otherwise.
3. **Issue an encryption Grant** if the link includes a signed public key. The owner signs off chain.
4. **Fund Filecoin Pay**, unless the link asks only for the approval. It offers a permit deposit from the wallet, or points to the Pay account page when the wallet lacks the USDFC.

For encrypted login, the app checks the session key's signature before you can approve anything. The Grant expires with the earliest requested permission. A Grant-only request skips authorization and lets you choose the expiry. Copy the Grant into your CLI before you leave or reload the page. The app keeps it only for this visit. Revoking a session key cannot take back encryption keys the recipient already has.

| Param                   | Meaning                                                                                                                                                                                                              |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `network`               | `mainnet` or `calibration`. Required unless the link is bare. The page asks to switch the wallet when it is on the other network                                                                                     |
| `authorize` or `signer` | Session key address to authorize, all lowercase or EIP-55 checksummed. The private key stays with the tool that made it; the app never sees it                                                                       |
| `scopes`                | Comma-separated permissions from `createDataSet`, `addPieces`, `schedulePieceRemovals`, and `terminateService`. Omit for a Grant-only request. The app drops unknown IDs and refuses an empty list.                  |
| `pubkey`, `pubkeysig`   | The session key's public encryption key and its signature over that key                                                                                                                                              |
| `node`, `maxdepth`      | The requested `groupKey` or `group:<path>` and the maximum delegation depth. The CLI requests zero further delegations.                                                                                              |
| `name`                  | Suggested session key name, recorded on chain as the authorization's `origin`. Cut to 64 characters. Default: `filecoin-app`                                                                                         |
| `days`                  | Suggested days until the authorization expires, capped at 365. Default: 30                                                                                                                                           |
| `deposit`               | USDFC to add on top of what Filecoin Pay holds. Without `balance`, the step is done once this tab sees that much go in. The amount the tab opened with is kept in `sessionStorage` for an hour, so a reload keeps it |
| `balance`               | USDFC the account needs available in Filecoin Pay. The funds step checks this target, debt included, rounded up to the cent                                                                                          |
| `operator`              | `fwss`. With `approval` and no `deposit` or `balance`, the link asks only for the Warm Storage approval                                                                                                              |
| `approval`              | `unlimited`: Warm Storage counts as approved only without spending limits, as tools built on synapse-core need                                                                                                       |

A value the page cannot read, such as a misspelled address, a missing network or a zero deposit, refuses the whole link: the page shows why and offers nothing. Only `name` and `days` fall back to their defaults. `src/lib/setup-request.ts` holds the parsing, and `src/lib/setup-status.ts` decides what each step offers.

### WebMCP

The app registers [WebMCP](https://webmachinelearning.github.io/webmcp/) tools, so a browser agent can prepare the same request without building a URL, and read the account and its storage:

| Tool                    | Where              | What it does                                                                                                                                                                                                                                                                                    |
| ----------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prepare_setup_request` | Every page         | Opens setup for authorization, approval, or funding. It takes `signer`, `scopes` as an array, `days` as a number, and `unlimitedApproval` as a boolean. `network` defaults to the wallet's, and `scopes` to the first three. It never signs anything                                            |
| `get_setup_status`      | `/dashboard/setup` | Reports the wallet connection, network, link errors, scope expiries, Warm Storage approval, balance, shortfall, and completion status. For encryption requests it reports whether the owner issued a Grant. It never returns the Grant itself.                                                  |
| `get_account_summary`   | Every page         | Read-only. Reports a wallet's Filecoin Pay funds, monthly spend and runway, the Warm Storage approval, and whether it can pay for a new upload. When it cannot, it returns a setup link with `approval=unlimited` and, when it needs funds, the `deposit` and the `balance` it leaves available |
| `list_data_sets`        | Every page         | Read-only. Lists a wallet's data sets                                                                                                                                                                                                                                                           |
| `list_pieces`           | Every page         | Read-only. Lists a data set's pieces, each with a retrieval URL                                                                                                                                                                                                                                 |
| `lookup_piece`          | Every page         | Read-only. Finds the data sets that hold a PieceCID v2                                                                                                                                                                                                                                          |
| `list_session_keys`     | Every page         | Read-only. Lists the session keys a wallet authorized, with each permission's expiry and on-chain name                                                                                                                                                                                          |

The read-only tools default to the connected wallet and to the network in the page URL, else the wallet's network. Their input schemas come from the zod schemas in `src/lib/read-tools.ts`, which also parse each call. Bad input and failed reads return `{ ok: false, errors }` instead of throwing. Lists take `limit` (up to 100) and the previous page's `nextCursor`.

WebMCP is an early preview. Production turns it on for Chrome 149 and later through the [WebMCP origin trial](https://developer.chrome.com/origintrials/#/register_trial/4163014905550602241): `src/start.ts` sends the `Origin-Trial` token for `https://filecoin.cloud` and its subdomains, which expires on 2027-03-30. Renew the token before then, or remove the header when the trial ends. The token does not cover other origins, such as PR previews and local dev, so use `chrome://flags/#enable-webmcp-testing` there. Other browsers skip the tools, and the page works the same.

The ChatGPT desktop app's built-in browser calls WebMCP tools "site tools", and the ChatGPT Chrome extension also finds them. That runtime does not check input against `inputSchema` and passes no `options` to `execute`, so each tool validates its own input. See the [Codex site tools compatibility notes](https://docs.mcp-b.ai/reference/webmcp/codex-site-tools).

## Deploy

The app deploys as a Worker (`cloudflare.config.ts`) at https://poc.filecoin.cloud. The Worker renders pages, and Cloudflare serves the client build from `.cloudflare/output/v1/workers/default/assets` as static assets. `public/_headers` sets the cache headers for those assets. [`.github/workflows/filecoin-app.yml`](../../.github/workflows/filecoin-app.yml) mirrors filecoin-api's workflow:

| Trigger                        | Result                                                                                                                                                                                                                                |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Push to `main`                 | Waits until `https://api.filecoin.cloud` answers a `/v1` request, so the app never deploys before the routes it calls. Then runs typecheck, tests, lint and `cf build`, then `cf deploy --prebuilt` and probes a server-rendered page |
| Pull request opened or updated | Runs `cf previews deploy --preview-name pr-<number>`, probes the preview, and comments the URL on the PR                                                                                                                              |
| Pull request closed            | `cf previews delete pr-<number> --worker fil-app --force`                                                                                                                                                                             |

The production deploy uses its own `fil-app-production` GitHub environment. The workflow uses the same `CLOUDFLARE_API_TOKEN` repository secret as filecoin-api, and `cloudflare.config.ts` pins the same FilOz account ([setup](../filecoin-api/README.md#setup)).
