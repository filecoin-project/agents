# filecoin-page

A browser gateway for content stored on Filecoin, made for the domain `filecoin.page`. It opens a root CID, a DNSLink name, or an encrypted share link. A service worker fetches the content from storage providers and checks every block against its CID. Shares are decrypted in the page with [`@filecoin-project/encryption`](../../packages/encryption/README.md).

- A folder with an `index.html` renders as a web page.
- A folder without one renders as a file tree.
- A file opens in a viewer for its type: image, video, audio, code, Markdown, or PDF.

The app has a help page for visitors at `https://filecoin.page/help`, in `src/app/help.tsx`. It lists every address the gateway reads and what each screen does, so update it when a feature changes.

[filecoin.page design and decisions](../../docs/filecoin/filecoin-page.md) explains how it works and why.

Built with:

- [Vite](https://vite.dev) and the [Cloudflare Vite plugin](https://developers.cloudflare.com/workers/vite-plugin/), which runs the Worker in workerd in development and in `vite preview`
- A Cloudflare Worker with [static assets](https://developers.cloudflare.com/workers/static-assets/)
- [React](https://react.dev) and [shadcn/ui](https://ui.shadcn.com) on [Base UI](https://base-ui.com), styled with [Tailwind CSS](https://tailwindcss.com)
- [`@pierre/trees`](https://trees.software), [`@pierre/diffs`](https://diffs.com), `@pierre/highlights`, and `@pierre/words`
- [pdf.js](https://mozilla.github.io/pdf.js/)
- [`@filecoin-project/unixfs`](../../packages/unixfs/README.md) and [`@filecoin-project/car`](../../packages/car/README.md) for the data formats

## Layout

| Path                | Contents                                                                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/ipfs`          | The retrieval engine: routing, CAR streams, block verification, UnixFS, DNSLink. No DOM and no service worker APIs, so Node tests it                               |
| `src/piece`         | Pieces: provider lookup, the download that verifies a PieceCID v2, and the index of a CAR inside a piece                                                           |
| `src/sw`            | The service worker: the fetch handler, the block store, and the relay of decrypted files                                                                           |
| `src/app`           | The page: the shell's entry `main.ts`, the React root `ui.tsx`, the file browser, the share flow, the owner's wallet flow, and one module per viewer under `views` |
| `src/components`    | The Filecoin logo, and the shadcn/ui components under `ui`                                                                                                         |
| `src/styles.css`    | The Tailwind CSS theme: the Filecoin brand colors, light and dark tokens, and the colors of the Pierre viewers                                                     |
| `src/shared`        | What the page, the service worker, and the Worker share: addresses, media types, ranges, and messages                                                              |
| `worker`            | The Cloudflare Worker: redirects, 404s for missing assets, and the shell                                                                                           |
| `vite.config.ts`    | The page and the Worker                                                                                                                                            |
| `vite.sw.config.ts` | The service worker, built as one file at `/_fp/sw.js`                                                                                                              |
| `test`              | Vitest suites for Node.js, Chromium, and workerd. The router and gateway fixtures are in `test/helpers/fixture.ts`.                                                |
| `test/e2e`          | End-to-end tests of the built app: Vitest runs them, and Playwright drives Chromium                                                                                |

## Development

From the repository root, build the workspace libraries and start the dev server.

```bash
bun run turbo run dev --filter=filecoin-page
```

Open `http://{cid}.localhost:5173/`, with a CIDv1 in base32 in place of `{cid}`. For a piece, open `http://localhost:5173/piece/{pieceCid}`, which redirects to the piece's origin. Browsers resolve every `*.localhost` name to this machine and treat it as a secure context, so the service worker runs. In development the service worker loads as a module from `src/sw/index.ts`, and plain-http providers count.

| Variable                 | Default                                                           | Meaning                                                          |
| ------------------------ | ----------------------------------------------------------------- | ---------------------------------------------------------------- |
| `VITE_ROUTERS`           | `https://cid.contact,https://delegated-ipfs.dev`                  | Delegated routing endpoints, asked at the same time              |
| `VITE_DNS_RESOLVERS`     | `https://cloudflare-dns.com/dns-query,https://dns.google/resolve` | DNS-over-HTTPS endpoints for DNSLink                             |
| `VITE_FALLBACK_GATEWAYS` | `https://trustless-gateway.link`                                  | Gateways tried after every listed provider. Empty turns them off |
| `VITE_ALLOW_HTTP`        | off                                                               | `true` counts plain-http providers, for tests                    |
| `VITE_FILECOIN_API`      | `https://api.filecoin.io`                                         | The API that finds the providers of a piece                      |
| `VITE_MAX_PIECE_BYTES`   | 2 GiB                                                             | The largest piece the gateway verifies, for tests                |

## Components

`components.json` configures the [shadcn CLI](https://ui.shadcn.com/docs/cli) for the `base-luma` style on Base UI. To add a component, run the CLI from this directory:

```bash
bun run shadcn add dialog
```

The CLI writes the component to `src/components/ui`. Run `bun run check:fix` from the repository root afterward, because the generated code uses another format.

## Checks

Install Chromium once with `bun run playwright install chromium` from the repository root.

```bash
bun run --filter filecoin-page verify       # type checks, tests, and lint
bun run --filter filecoin-page test         # Node.js, Chromium, and workerd
bun run --filter filecoin-page test:node    # Node.js only
bun run --filter filecoin-page test:browser # Chromium only
bun run --filter filecoin-page test:worker  # Cloudflare Worker in workerd
bun run --filter filecoin-page test:e2e     # the built app, end to end
```

The `test` script runs three [Vitest](https://vitest.dev/) projects from `vitest.config.ts`.

- `node` tests the retrieval engine and shared code in Node.js.
- `browser` repeats those tests in Chromium and renders components in [Vitest Browser Mode](https://vitest.dev/guide/browser/).
- `worker` runs `test/worker.test.ts` in workerd with `@cloudflare/vitest-plugin`. The tests mock the app shell that `ASSETS.fetch` returns.

All three projects use [`iso-web/msw`](https://github.com/hugomrdias/iso-repo/tree/main/packages/iso-web) to select the MSW adapter for each runtime. Import `msw` from `test/helpers/msw.ts` and register handlers with `msw.use(...handlers)`. The helper rejects unhandled requests and resets handlers after each test. In Chromium, [`msw/vite`](https://mswjs.io/guides/integrations/vite) serves the service worker script.

CI runs the `e2e` project as a separate [Turborepo](https://turborepo.dev/) task. The app's `turbo.json` makes that task wait for `build` because both write to the same directory.

`test:e2e` writes its own build into `.cloudflare/output` and removes it when it ends, so a build made for the tests is never deployed. It builds the app against a local router, gateway, and DNS resolver, serves it with `vite preview`, and drives Chromium with Playwright through a stored website, a file tree, every viewer, DNSLink names, and open and restricted share links. Set `E2E_SHOTS` to a directory to save screenshots of each view: as it is, in the dark scheme, and at a phone's width.

## Deploy

`cloudflare.config.ts` routes `filecoin.page` and `*.filecoin.page/*` to the Worker, and the zone has a proxied wildcard DNS record: `*` as `AAAA` to `100::`.

The [`filecoin-page` workflow](../../.github/workflows/filecoin-page.yml) deploys on every push to `main` that changes the app, the encryption package, or the lockfile, and then checks that `https://filecoin.page` answers. The zone is in a different Cloudflare account from the other apps, so the workflow reads its own secrets from the `fil-page-production` environment:

| Secret                                | Value                                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------ |
| `FILECOIN_PAGE_CLOUDFLARE_API_TOKEN`  | An API token from the "Edit Cloudflare Workers" template, limited to that account and zone |
| `FILECOIN_PAGE_CLOUDFLARE_ACCOUNT_ID` | The id of the account that holds the `filecoin.page` zone                                  |

The workflow has no preview job, because a preview URL on `workers.dev` has no wildcard subdomains for content origins.

To deploy by hand, sign in with `cf auth login` and run:

```bash
CLOUDFLARE_ACCOUNT_ID=<account id> bun run turbo run deploy --filter=filecoin-page
```

Turborepo runs `build`, `typecheck`, `test`, and `lint` before it runs `deploy`. The `deploy` script runs `cf deploy --prebuilt`, which deploys the contents of `.cloudflare/output`.
