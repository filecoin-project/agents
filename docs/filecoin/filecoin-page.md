# filecoin.page design and decisions

[filecoin.page](https://filecoin.page/) retrieves and verifies content in the browser. A **root CID** lets the browser verify blocks as it reads a path or byte range. A **PieceCID** commits to the whole piece, so the browser must download and verify it before showing any content. A **DNSLink name** resolves to a root CID and an optional path.

The [Cloudflare Worker](../../apps/filecoin-page/worker/index.ts) serves the app shell and redirects visitors to the right origin. The [service worker](../../apps/filecoin-page/src/sw/index.ts) on that origin fetches content. For encrypted uploads, the page holds the key and decrypts files on demand.

## Addresses

Each content host has its own browser origin. A stored website can run scripts without sharing the apex's storage or service worker. One label per host also fits the wildcard certificate.

| Address                                       | What opens                                                                                          |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `https://filecoin.page/`                      | Address box for CIDs, DNSLink names, gateway URLs, and share links                                  |
| `https://filecoin.page/help`                  | [Visitor guide](https://filecoin.page/help). On a content host, `/help` belongs to the stored site. |
| `https://{cid}.filecoin.page/{path}`          | UnixFS content. The gateway writes CIDv1 in base32 and also reads base36 labels.                    |
| `https://{inlined-name}.filecoin.page/{path}` | DNSLink content. `docs.ipfs.tech` becomes `docs-ipfs-tech`. A literal hyphen becomes `--`.          |
| `https://p{digest}.filecoin.page/{path}`      | A verified [piece](#pieces)                                                                         |
| `https://filecoin.page/#v1/{cid}&d=…`         | A [share](#encrypted-shares) on the encrypted root's origin                                         |
| `https://filecoin.page/unlock/{cid}`          | [Owner wallet unlock](#opening-an-upload-with-the-owners-wallet) on the apex                        |

The apex redirects `/ipfs/{cid}`, `/ipns/{name}`, and `/piece/{pieceCid}` to their content hosts with `301`. A PieceCID v2 under `/ipfs/` also goes to the piece host. The [address parser](../../apps/filecoin-page/src/shared/address.ts) preserves the path and query. The address box also understands provider and API links.

A content host reserves [`/_fp/`](../../apps/filecoin-page/src/shared/protocol.ts) for the gateway. This leaves paths like `/assets/` available to the website.

| Path under `/_fp/`                      | Purpose                                                          |
| --------------------------------------- | ---------------------------------------------------------------- |
| `sw.js`, `assets/`                      | Service worker and app assets                                    |
| `browse/{path}`, `share`                | Force the file browser or open a share in the shell              |
| `api/stat`, `api/tree`, `api/providers` | Path metadata, streamed directory listings, and provider details |
| `api/piece`, `piece`                    | Piece progress and the verified download on a piece host         |
| `enc/{session}/{path}`                  | Decrypted file ranges from the page holding the session          |

## How a visit loads

On the first visit, the [shell](../../apps/filecoin-page/src/app/main.ts) installs the service worker. For a root CID, the Worker sends `Link` headers to preload both router requests on tab navigations. The shell looks up providers during installation and passes the results to the service worker. On a DNSLink host it can start the lookup early, but the service worker resolves the name independently.

Once the service worker controls the tab, the shell loads the React file browser while it waits for metadata. If the path serves a website, the shell reloads into the stored page. That first visit can download viewer code it won't use. Later navigations go straight to the service worker.

The service worker keeps the [shell](../../apps/filecoin-page/src/sw/shell.ts) in memory, falls back to the browser's HTTP cache after a restart, and refreshes the copy in the background when it's more than a minute old. Stored scripts can write Cache Storage, so the gateway uses the HTTP cache for app assets and rechecks content read from Cache Storage.

### Navigation and viewers

- A tab opens HTML directly. A directory with an `index.html` file opens as a website. The gateway adds a trailing slash before serving the index so relative links resolve correctly.
- A directory without an index opens in the file tree with its README if present. `/_fp/browse/` keeps the tree visible even for a website.
- Other files open in a [viewer](../../apps/filecoin-page/src/app/explorer.tsx). The file browser preloads each viewer before switching panes. Images support zoom and pan. Audio and video use native controls. PDF pages render as they scroll into view. Code has syntax highlighting, and Markdown supports source view, math, and Mermaid diagrams. Unknown types get a size and download button.
- Frames and subresources get file bytes. `?filename=` always requests an attachment. `?download` does too unless its value is `false`. On a first visit the shell starts the download once the service worker takes control.
- The **Verified** menu shows how the gateway checked the content, the relevant CIDs, and the providers it knows about.

### Redirects and single-page apps

The service worker checks [`_redirects`](../../apps/filecoin-page/src/sw/redirects.ts) at the site root and applies its rules only to missing paths. Existing files and directories take precedence. The shell's metadata lookup follows the same rules. A new DNSLink root gets its own rules.

The [parser](../../apps/filecoin-page/src/shared/redirects.ts) reads UTF-8 lines of `from to [status]`. The first whole-path match wins. `:name` captures one segment and a trailing `*` captures the rest as `:splat`.

| Status                                      | Result                                                                                                      |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `200`                                       | Serve a local path once, keeping the requested URL. A single-page app uses `/* /index.html 200`.            |
| `301` (default), `302`, `303`, `307`, `308` | Redirect. Request query values override target values. `ipfs://` and `ipns://` targets go through the apex. |
| `404`, `410`, `451`                         | Serve a local file with that status. A custom error page uses `/* /404.html 404`.                           |

A malformed file or one larger than 64 KiB gives missing paths a `500`. The gateway never guesses a fallback page. Decrypted shares skip these rules.

## Retrieval

1. **Find providers.** [Delegated routing](../../apps/filecoin-page/src/ipfs/routing.ts) asks `cid.contact` and `delegated-ipfs.dev` in parallel for `transport-ipfs-gateway-http` providers of the root. The browser uses HTTPS gateways with DNS addresses. The first request starts with up to two providers. Providers that a router lists later can join the race. Once the service worker verifies the first requested block against its CID, it cancels the other requests. Later requests start with the winner and try another after 1.5 seconds if needed.
2. **Read the path.** A provider can return the path and file in one CAR from `/ipfs/{root}/{path}?format=car&dag-scope=entity`. For a range the gateway adds `entity-bytes`. [UnixFS](../../packages/unixfs/README.md) verifies SHA-256 blocks against their CIDs and reads identity blocks directly from the CID.
3. **Recover.** The [network layer](../../apps/filecoin-page/src/ipfs/network.ts) retries interrupted reads from the next byte and moves providers that return bad blocks to the back. A `404` can end a guess such as `index.html`. For a known path it tries another provider. If a provider serves only raw blocks, the gateway reads up to six ahead. A shared block request continues until its last reader cancels.
4. **Try the public gateway last.** `trustless-gateway.link` can reach Bitswap peers. It runs only after the listed providers fail or none qualify. `VITE_FALLBACK_GATEWAYS` replaces the default. An empty value disables it.

The [gateway](../../apps/filecoin-page/src/ipfs/gateway.ts) caches directory and file structure blocks and the data blocks of files up to 8 MiB. Nonempty provider lists stay fresh for 10 minutes and remain usable for up to 24 hours during a refresh. A repeat visit can still make network requests.

### DNSLink

The [resolver](../../apps/filecoin-page/src/ipfs/dnslink.ts) asks Cloudflare and Google for `_dnslink.{name}` TXT records over HTTPS. The first usable record wins. It follows up to four links to other names, preserving subpaths. DNS chooses the root. CID checks prove the bytes match that root.

The [service worker](../../apps/filecoin-page/src/sw/dnslink.ts) keeps the shortest TTL in the chain, clamped between one minute and one hour. After expiry a navigation waits up to 1.5 seconds for a fresh answer before using the last confirmed root. It binds up to 64 clients to their roots so subresources normally read the same release as their page.

A restart loses those bindings. The next request waits for DNS, even for an open page. If no resolver answers, the worker can use a stored record offline. A confirmed missing record clears the old root and bindings.

## Pieces

A PieceCID v2 can open content before providers announce the CIDs inside it. The full CID in base32 exceeds the 63-character DNS label limit. The [piece label](../../apps/filecoin-page/src/shared/piece.ts) uses `p` followed by the multihash digest in base36. The parser accepts only the spelling it generates. Tree height and padding give the expected byte count. The parser rejects a taller tree than the data requires.

### Find a provider

The [loader](../../apps/filecoin-page/src/piece/lookup.ts) tries the API and its index on mainnet, then on calibration. A `network` parameter limits these lookups to one network. The first verified copy wins.

1. Ask `api.filecoin.io/get/{pieceCid}?network={network}` for a redirect. A numeric `provider` hint goes to the API for use when the index has no copy.
2. Read `/v1/{network}/pieces?pieceCid={pieceCid}&limit=50` and check up to eight distinct provider IDs through `/v1/{network}/providers/{id}`. Skip removed copies and inactive providers.
3. Ask the routers for `transport-filecoin-piece-http` providers.
4. Try the provider URL from the link last. Pasting a provider's `/public/` or `/piece/` URL into the address box sets this hint. Pasting an API `/get/` URL preserves its numeric provider hint instead.

For direct provider requests the loader tries `/public/{pieceCid}` first, then `/piece/{pieceCid}` after a `404`. The [API's own redirects](retrieval.md) can also open an indexed root when a client asks for `browser=true`.

### Verify, then serve

[PieceLoader](../../apps/filecoin-page/src/piece/piece.ts) streams the download through the commitment hasher and writes 1 MiB chunks to Cache Storage. The page polls `/_fp/api/piece` every 400 ms for progress. A wrong size or commitment discards the copy and sends the loader to the next provider.

After verification, the service worker serves ranges locally. It checks each chunk read from storage against a SHA-256 digest held in memory and keeps four recent chunks in memory. A changed chunk stops the read and forces a new download. After a restart the worker verifies the entire stored copy against the PieceCID again.

The [CAR indexer](../../apps/filecoin-page/src/piece/car-index.ts) records the first offset for each block during download. A complete CARv1 opens as content if it has exactly one root and the root block is present or inline. The gateway reads blocks from the piece and verifies their CIDs. Everything else, including a multi-root CAR, opens as one file. Its first bytes determine the viewer.

A CAR stays on the piece origin. Following a root from the header before verification would let a provider choose the destination. After verification, opening the details menu can trigger a router lookup for up to five seconds. If the root has a gateway, the menu links to the same path on the root origin. Shares skip this lookup. The file browser offers downloads of individual files and the whole verified CAR.

## Encrypted shares

An [open share link](encryption.md#share-links-open-one-upload) carries the Access key in `&k=`. A restricted link asks for it separately. The `d` field carries a piece grant or a signed Delivery. A restricted link still requires readable ciphertext. [Provider restrictions](encryption.md#private-data-sets-gate-the-ciphertext-too) apply separately.

1. The apex moves the fragment to `/_fp/share` on the encrypted root's host. Browsers omit fragments from HTTP requests. The shell removes `&k=` from the address bar before it starts retrieval. Reloading asks for the key again.
2. The [page](../../apps/filecoin-page/src/app/share-archive.ts) reads the verified envelope by range, caching the first 256 KiB. On a piece host it waits for verification and compares the link's CID with the CAR's root. If they differ, the link opens on its own root's host. The [encryption package](../../packages/encryption/README.md) opens the archive metadata and decrypts only the file ranges requested.
3. The [service worker](../../apps/filecoin-page/src/sw/relay.ts) forwards `/_fp/enc/{session}/{path}` requests to the page holding the session over a `MessageChannel`. The page returns one chunk per pull. This lets a video seek while the key stays in the page. Closing the page ends the session.

Decrypted paths stay out of the address bar. The viewer sandboxes decrypted documents and blocks scripts and remote resources, including remote images in Markdown and Mermaid diagrams. Root-relative links in a decrypted frame stay inside the share. A link pasted directly at `https://{cid}.filecoin.page/#v1/…` keeps the path `/`. The apex and address box use the dedicated share route.

### Opening an upload with the owner's wallet

**Sign `GroupKey` only on `https://filecoin.page`.** Anyone with the signature can derive keys for every upload in the group. Stored sites run on subdomains. The apex blocks framing and isolates its window from openers.

Opening an encrypted upload without a link brings up a share prompt. Only a root CID host offers **Open with your wallet**. The [unlock page](../../apps/filecoin-page/src/app/unlock.tsx) runs on the apex and uses its own gateway.

1. [Check the root](../../apps/filecoin-page/src/app/owner.ts). It must be the envelope itself or a directory containing only `encrypted.fee`. A truncated listing fails. This keeps stored scripts away from the destination that receives the open link.
2. Find an extension wallet through EIP-6963 or `window.ethereum`. If the header names an owner in `foc/own`, check the selected account before signing.
3. Look up `foc/kc` for the group key ID in the owner's data sets. The page queries `/v1/{network}/data-sets?payer={owner}` on both networks, with a four-second deadline and up to five pages of 200 per network. One matching commitment suffices if the other network has no answer.
4. Keysmith checks the derived key against that commitment after one signature. If the networks disagree, the commitment is missing, or the key fails the check, Keysmith compares two signatures. The [wallet adapter](../../apps/filecoin-page/src/app/wallet.ts) reuses the signatures during link creation and clears them afterward.
5. Authenticate the archive metadata before creating an open link. The public envelope header alone cannot prove which upload the key opens. The page replaces itself with the link on the root's origin.

## Hosting

[Cloudflare](../../apps/filecoin-page/cloudflare.config.ts) routes the apex and `*.filecoin.page/*` to the Worker. Static assets take precedence. The Worker returns the shell for `/_fp/browse` and its paths and for `/_fp/share`. Missing assets and attempts to register a stored site's own service worker get `404`.

The [production workflow](../../.github/workflows/filecoin-page.yml) deploys selected changes on `main` through `fil-page-production` in a separate account. See [deployments](deployments.md) for DNS and [the app README](../../apps/filecoin-page/README.md#development) for configuration and local checks.

## Benchmark summary

On 2026-12-04 the [benchmark](../../apps/filecoin-page/scripts/bench.ts) ran in headless Chromium on a US cloud host. The table shows medians from seven runs. A cold visit used a new profile. A warm visit reused it.

| Content                    | filecoin.page cold / warm | Comparison cold / warm |
| -------------------------- | ------------------------- | ---------------------- |
| Website                    | 2.06 s / 0.26 s           | 2.44 s / 0.29 s        |
| Folder                     | 2.00 s / 0.25 s           | 1.79 s / 0.09 s        |
| 120 kB image               | 1.33 s / 0.14 s           | 1.62 s / 0.13 s        |
| 167 MB video ready to play | 1.79 s / 0.15 s           | 2.39 s / 0.37 s        |
| Seek to 5:00               | 0.89 s / 0.53 s           | 2.11 s / 1.11 s        |
| Encrypted share            | 2.20 s / 0.53 s           | 2.47 s / 0.32 s        |

The comparison used viewer.filecoin.cloud for the share and inbrowser.link for the other rows. Only filecoin.page rendered the README for the folder and share. The encryption viewer needed the envelope's file CID. Video playback transferred 0.9 MB on filecoin.page and 56 MB on inbrowser.link. To repeat the comparison, run `node scripts/bench.ts 7` in `apps/filecoin-page`.

## Limits and follow-ups

- **Pieces.** The default verification limit is 2 GiB (`VITE_MAX_PIECE_BYTES`). Browser storage estimates can be wrong. If the piece exceeds the limit or available space, the gateway offers an unverified direct link when it can find one. Interrupted downloads restart from zero. A 325 MB piece took 81.6 seconds in the December 4 checks. Opening an indexed root directly avoids waiting for the whole piece.
- **Addresses.** Labels must fit in 63 characters. The piece parser caps tree height at 47. Legacy PieceCID v1 lacks an exact byte length. DNSLink supports names, but IPNS keys remain unsupported.
- **UnixFS.** Only SHA-256 and identity hashes are supported. The gateway looks up providers for the root and assumes they hold the DAG. Tree listings stop at 5,000 entries, 5,000 HAMT shards, or a cumulative path length of 4,194,304 UTF-16 code units. Symlinks can appear in the tree but cannot be opened.
- **Availability.** In the December 4 sample, 11 of 13 DNSLink names had no listed HTTP gateway. Bitswap-only content depends on the configured fallback. Stored provider lists can affect availability, but every block still needs to match its CID.
- **Wallets.** The owner needs a deterministic secp256k1 signer. The gateway accepts neither session keys nor a recipient's wallet address for unlock. Each visit requires signing again. Remembering a browser would require a separate design for storing a Grant on the apex.
- **Viewers.** Decrypted sites that rely on JavaScript lose that functionality. PDFs lack text selection and optional character maps. One in seven video seeks took five seconds in the benchmark. The cause remains open.
- **Origins.** As of 2026-12-13, `filecoin.page` was absent from the [Public Suffix List](https://publicsuffix.org/list/public_suffix_list.dat). Subdomains can share domain cookies and face site-wide storage quotas. The workflow has no PR previews because `workers.dev` preview URLs lack wildcard content hosts.
