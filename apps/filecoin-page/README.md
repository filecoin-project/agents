# filecoin-page

A browser gateway for content stored on Filecoin, made for the domain `filecoin.page`. It opens a root CID, a DNSLink name, or an encrypted share link. A service worker fetches the content from storage providers and checks every block against its CID. Shares are decrypted in the page with [`@filecoin-project/encryption`](../../packages/encryption/README.md).

- A folder with an `index.html` renders as a web page.
- A folder without one renders as a file tree.
- A file opens in a viewer for its type: image, video, audio, code, Markdown, or PDF.

[filecoin.page design and decisions](../../docs/filecoin/filecoin-page.md) explains how it works and why.

Built with:

- [Vite](https://vite.dev) and the [Cloudflare Vite plugin](https://developers.cloudflare.com/workers/vite-plugin/), which runs the Worker in workerd in development and in `vite preview`
- A Cloudflare Worker with [static assets](https://developers.cloudflare.com/workers/static-assets/)
- [React](https://react.dev) and [shadcn/ui](https://ui.shadcn.com) on [Base UI](https://base-ui.com), styled with [Tailwind CSS](https://tailwindcss.com)
- [`@pierre/trees`](https://trees.software), [`@pierre/diffs`](https://diffs.com), `@pierre/highlights`, and `@pierre/words`
- [pdf.js](https://mozilla.github.io/pdf.js/)
- [multiformats](https://github.com/multiformats/js-multiformats), `@ipld/dag-pb`, and `ipfs-unixfs` for the data formats

## Layout

| Path                | Contents                                                                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/ipfs`          | The retrieval engine: routing, CAR streams, block verification, UnixFS, DNSLink. No DOM and no service worker APIs, so Node tests it             |
| `src/sw`            | The service worker: the fetch handler, the caches, and the relay of decrypted files                                                              |
| `src/app`           | The page: the shell's entry `main.ts`, the React root `ui.tsx`, the file browser, the share flow, and one module per viewer under `views`        |
| `src/components`    | The Filecoin logo, and the shadcn/ui components under `ui`                                                                                       |
| `src/styles.css`    | The Tailwind CSS theme: the Filecoin brand colors, light and dark tokens, and the colors of the Pierre viewers                                   |
| `src/shared`        | What the page, the service worker, and the Worker share: addresses, media types, ranges, and messages                                            |
| `worker`            | The Cloudflare Worker: redirects, 404s for missing assets, and the shell                                                                         |
| `vite.config.ts`    | The page and the Worker                                                                                                                          |
| `vite.sw.config.ts` | The service worker, built as one file at `/_fp/sw.js`                                                                                            |
| `test`              | Vitest tests, with a fake router and gateway in `helpers/fixture.ts`. They run in Node.js and again in Chromium. `browser` holds component tests |
| `e2e`               | End-to-end tests of the built app: Vitest runs them, and Playwright drives Chromium                                                              |
| `demo/showcase`     | A folder with one file for every viewer, to store on Filecoin and open on filecoin.page                                                          |

## Development

```bash
pnpm --filter filecoin-page dev
```

Open `http://{cid}.localhost:5173/`, with a CIDv1 in base32 in place of `{cid}`. Browsers resolve every `*.localhost` name to this machine and treat it as a secure context, so the service worker runs. In development the service worker loads as a module from `src/sw/index.ts`, and plain-http providers count.

| Variable                 | Default                                                           | Meaning                                                          |
| ------------------------ | ----------------------------------------------------------------- | ---------------------------------------------------------------- |
| `VITE_ROUTERS`           | `https://cid.contact,https://delegated-ipfs.dev`                  | Delegated routing endpoints, asked at the same time              |
| `VITE_DNS_RESOLVERS`     | `https://cloudflare-dns.com/dns-query,https://dns.google/resolve` | DNS-over-HTTPS endpoints for DNSLink                             |
| `VITE_FALLBACK_GATEWAYS` | `https://trustless-gateway.link`                                  | Gateways tried after every listed provider. Empty turns them off |
| `VITE_ALLOW_HTTP`        | off                                                               | `true` counts plain-http providers, for tests                    |

## Components

`components.json` configures the [shadcn CLI](https://ui.shadcn.com/docs/cli) for the `base-luma` style on Base UI. To add a component, run the CLI from this directory:

```bash
pnpm exec shadcn add dialog
```

The CLI writes the component to `src/components/ui`. Run `pnpm check:fix` from the repository root afterward, because the generated code uses another format.

## Checks

```bash
pnpm --filter filecoin-page check        # types, unit tests, lint
pnpm --filter filecoin-page test:browser # the unit tests and the component tests, in Chromium
pnpm --filter filecoin-page test:e2e     # the built app, end to end
pnpm --filter filecoin-page test:live    # the gateway code against real routers and providers
```

All tests run on [Vitest](https://vitest.dev/), as three projects in `vitest.config.ts`. `test` runs the `unit` project in Node.js. `test:browser` and `test:e2e` need Playwright's Chromium, which `pnpm exec playwright install chromium` downloads. In CI, `check` runs the unit tests, and the `filecoin-page` workflow runs the other two.

`test:browser` uses [Vitest Browser Mode](https://vitest.dev/guide/browser/). It runs the unit tests again in Chromium, where the retrieval code runs for real, and the tests in `test/browser`, which render one component each.

`test:e2e` builds the app against a local router, gateway, and DNS resolver, serves it with `vite preview`, and drives Chromium with Playwright through a stored website, a file tree, every viewer, DNSLink names, and open and restricted share links. Set `E2E_SHOTS` to a directory to save screenshots of each view: as it is, in the dark scheme, and at a phone's width.

`test:live` needs the network, and isn't part of `check`. It reads public content that was on HTTP providers on 2026-12-04, so a failure can mean the content moved. [Live checks](../../docs/filecoin/filecoin-page.md#live-checks-on-2026-12-04) records the first run.

## Deploy

No workflow deploys this app. `wrangler.jsonc` routes `filecoin.page` and `*.filecoin.page/*` to the Worker, and the zone has a proxied wildcard DNS record: `*` as `AAAA` to `100::`. To deploy, log Wrangler in to the account that holds the `filecoin.page` zone and run:

```bash
CLOUDFLARE_ACCOUNT_ID=<account id> pnpm --filter filecoin-page run deploy
```

The script builds the app, then runs `wrangler deploy`.
