# filecoin.page design and decisions

filecoin.page is a browser gateway for content stored on Filecoin. It opens a root CID, a DNSLink name, or an encrypted share link. The browser fetches the content from storage providers, checks every block against its CID, and decrypts shares with a key that never leaves the page. The code is in [`apps/filecoin-page`](../../apps/filecoin-page/README.md).

This document explains how the app works and why. The [decision log](#decision-log) lists each choice in the order it was made. The app replaces two earlier apps: the IPFS [service worker gateway](https://github.com/ipfs/service-worker-gateway) and the [Filecoin encryption viewer](https://github.com/FilOzone/filecoin-encryption-viewer). It copies their behavior where that behavior is right, and none of their structure.

## What a visitor sees

| Address                                | Result                                                        |
| -------------------------------------- | ------------------------------------------------------------- |
| A folder that has an `index.html`      | The folder as a web page, in the tab, with no frame around it |
| A folder without an `index.html`       | A file tree, with the folder's README open beside it          |
| An HTML file                           | The page                                                      |
| An image                               | A viewer with zoom and pan                                    |
| A video or audio file                  | The browser's player, with seeking                            |
| A source file                          | Highlighted code                                              |
| A Markdown file                        | The rendered document, with a switch to its source            |
| A PDF                                  | The pages, drawn as they scroll into view                     |
| Any other file                         | Its size and a download button                                |
| A share link (`#v1/{cid}&d=…`)         | The decrypted upload in the same file tree and viewers        |
| An encrypted root CID without its link | A prompt for the share link                                   |

The original request said "folders with index.html should render file tree". A folder with an `index.html` was already assigned to render as a web page, so this document reads that line as "folders without index.html". `/_fp/browse/` shows the file tree for any folder, including one with an `index.html`.

## Addresses

Each root gets an origin of its own, so the browser's same-origin policy keeps one site's storage, cookies, and service worker away from every other site.

| Address                                    | Serves                                                                |
| ------------------------------------------ | --------------------------------------------------------------------- |
| `https://{cid}.filecoin.page/{path}`       | A path under a root CID. The label is the CIDv1 in base32             |
| `https://{inlined-name}.filecoin.page/`    | What a DNSLink name points at. `docs.ipfs.tech` is `docs-ipfs-tech`   |
| `https://filecoin.page/ipfs/{cid}/{path}`  | A redirect to the CID's origin                                        |
| `https://filecoin.page/ipns/{name}/{path}` | A redirect to the name's origin                                       |
| `https://filecoin.page/#v1/{cid}&d=…`      | A share link. The page moves it to the CID's origin, fragment and all |
| `https://filecoin.page/`                   | The home page, with one box that takes any of the above               |

The app keeps one path prefix for itself on every content origin: `/_fp/`. It holds the service worker (`/_fp/sw.js`), the built assets (`/_fp/assets/`), the two JSON endpoints the page calls (`/_fp/api/stat` and `/_fp/api/tree`), the file browser's own address (`/_fp/browse/{path}`), and decrypted files (`/_fp/enc/{session}/{path}`). A stored site keeps every other path, `/assets/` included.

## How a first visit loads

```mermaid
sequenceDiagram
  participant B as Browser
  participant W as Cloudflare Worker
  participant R as Routers and DNS
  participant P as Storage provider
  B->>W: GET {cid}.filecoin.page/docs/
  W-->>B: app shell (about 30 kB of script)
  par while the service worker installs
    B->>R: find providers of the root CID
  and
    B->>W: /_fp/sw.js
  end
  B->>B: hand the providers to the service worker
  B->>P: one CAR request for the path
  P-->>B: blocks, each checked against its CID
  B->>B: web page: reload into it. Anything else: open the viewer
```

A later visit never reaches the Worker for content. The service worker answers the navigation itself: with the stored page when the path is a web page, and with its cached copy of the shell when a viewer should open.

## Retrieval

The service worker is the gateway. It has no Helia and no libp2p. It speaks two HTTP protocols and verifies everything it reads.

1. **Find providers.** It asks [delegated routing](https://specs.ipfs.tech/routing/http-routing-v1/) at `cid.contact` and `delegated-ipfs.dev` at the same time, and reads each answer as a stream. It keeps a provider that lists a [trustless gateway](https://specs.ipfs.tech/http-gateways/trustless-gateway/) on an https DNS address, which is what a browser can fetch. The first usable provider starts the download. The rest arrive as fallbacks.
2. **Fetch one CAR.** For a path, it asks one provider for `/ipfs/{root}/{path}?format=car&dag-scope=entity`, with `entity-bytes` for a range. The answer holds every block from the root to the file's last byte in the order the reader needs them, so resolving a path and reading the file cost one request. Curio answers these requests, as [Retrieval through `/get/{cid}`](retrieval.md) records.
3. **Verify.** It hashes each block with WebCrypto and compares the hash with the CID before any byte of it is used. A block that fails is dropped, and the provider that sent it is moved to the back.
4. **Recover.** If a stream stops, the worker asks again from the byte it stopped at, on the same provider or the next. A provider that doesn't serve CARs gets single block requests, six in flight at a time. A request that hasn't answered in 1.5 seconds is raced against the next provider.
5. **Remember.** Verified directory and file-structure blocks go to the Cache API, and so do the data blocks of files up to 8 MiB. The provider list is fresh for 10 minutes and usable for a day. A second visit to a small site makes no network request.

A range request from a video player becomes a CAR request for only those bytes. A cancelled download cancels the provider request.

### DNSLink

A host whose first label holds an inlined DNS name serves what that name's [DNSLink](https://dnslink.dev/) record points at. The worker reads the TXT record of `_dnslink.{name}` from two DNS-over-HTTPS resolvers at once, Cloudflare's and Google's, and takes the first answer. It follows a record that points at another DNSLink name, up to four times. It doesn't resolve IPNS keys.

The answer is kept for its TTL, clamped to between one minute and one hour. A navigation after that asks again, waits up to 1.5 seconds, and falls back to the last answer. Requests that aren't navigations never ask, so every file of one page load comes from the same version. A visited site still opens offline.

The record is the one part of a load that isn't verified. A resolver that lies can point a name at other content. Every block under the CID it names is still checked.

## Which response a navigation gets

The service worker decides this for each request:

| Request                                                        | Response                                                      |
| -------------------------------------------------------------- | ------------------------------------------------------------- |
| A tab navigates to an HTML file, or a folder with `index.html` | The stored bytes                                              |
| A tab navigates to anything else, or to a path that fails      | The app shell, which opens the viewer, the tree, or the error |
| A page asks for a subresource, or a frame navigates            | The stored bytes, whatever their type                         |
| Any request with `?download=true` or `?filename=`              | The stored bytes, as a download                               |
| A folder URL without its trailing slash                        | A redirect to the URL with the slash                          |

This rule is what lets one app be both a website host and a file viewer. An image opened in a tab gets the viewer. The same image in a page's `<img>` gets its bytes.

## Encrypted shares

A share link names an encrypted root CID and carries a Keysmith Grant, as [Encryption with FEE and Keysmith](encryption.md) describes. The app opens it with [`@filecoin-project/encryption`](../../packages/encryption/README.md):

1. The apex page moves the link to the CID's own origin. The fragment moves with it and never reaches a server.
2. The page removes the key (`&k=`) from the address bar before it makes any request, so a reload or a copied address doesn't carry it. A reload asks for the Access key and says why.
3. The envelope is fetched like any other file: found through routing, fetched as CAR ranges, and verified block by block.
4. `openArchive` decrypts the upload's metadata, which lists every file. The first 256 KiB of the envelope are fetched once, so a small upload opens with one request.
5. Each file is served at `/_fp/enc/{session}/{path}`. The service worker forwards a request for that path to the page over a `MessageChannel`, and the page answers with the decrypted byte range. The page decrypts one chunk per pull, so a slow reader slows the decryption instead of filling memory.

The key stays in the page that opened the link. The service worker handles decrypted bytes, and never the key. Closing the page ends the session, and its URLs stop working.

Three rules protect the person who opens a share:

- **File names stay out of the address bar.** The address stays the share link, without its key, whatever file is open.
- **A decrypted web page loads nothing from other sites.** Its response carries a Content Security Policy that allows only the share's own files. A request to another site would tell that site who opened the share.
- **Markdown in a share loads no remote images**, for the same reason.

`archive.open(path, { offset, length })` is new in the encryption package. It decrypts only the leaves a range overlaps, which is what lets a video in a share seek.

## The viewers

The page is plain TypeScript and DOM calls, with no UI framework. The shell is the only script a first visit waits for, and it is about 30 kB. Each viewer is a chunk of its own, fetched when a file of its kind opens.

| Content      | Drawn by                                                                                                                         |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| File tree    | [`@pierre/trees`](https://trees.software), which draws only the rows in view                                                     |
| Code         | [`@pierre/diffs`](https://diffs.com) with the [`@pierre/highlights`](https://www.npmjs.com/package/@pierre/highlights) tokenizer |
| Markdown     | [`@pierre/words`](https://www.npmjs.com/package/@pierre/words), with code fences highlighted by `@pierre/highlights`             |
| PDF          | [pdf.js](https://mozilla.github.io/pdf.js/), reading the file with range requests                                                |
| Image        | The app's own viewer: wheel and pinch zoom at the pointer, drag to pan, double-click for 100%                                    |
| Video, audio | The browser's player                                                                                                             |

A stored source and a decrypted share give the viewers the same two things: a tree of paths, and a URL that serves each file with range support. No viewer knows which one it has.

## Hosting

A Cloudflare Worker with [static assets](https://developers.cloudflare.com/workers/static-assets/) serves the shell, and never touches content. It answers three kinds of request:

- `/ipfs/{cid}` and `/ipns/{name}` on the apex, with a redirect to the content origin.
- A missing file under `/_fp/`, with a 404. A shell with a 200 in its place could be cached as that file.
- Every other path on every host, with the shell and its Content Security Policy.

`wrangler.jsonc` routes `filecoin.page` and `*.filecoin.page/*` to the Worker. The zone needs a proxied wildcard DNS record. Universal SSL covers one level of subdomain, which is why a content origin is `{cid}.filecoin.page` and not `{cid}.ipfs.filecoin.page`. The first deploy ran by hand on 2026-12-04, from a machine logged in to the personal Cloudflare account that holds the zone. No workflow deploys the app.

## Decision log

| #   | Decision                                                                                       | Why                                                                                                                                                  |
| --- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | One origin per root CID, as `{cid}.filecoin.page`                                              | Sites and shares are isolated by the browser. One label keeps every host inside the free wildcard certificate                                        |
| 2   | A service worker is the gateway, and a small Worker serves only the shell                      | Verification and decryption happen in the browser, so no server has to be trusted with content or keys                                               |
| 3   | HTTP only: delegated routing and trustless gateways, without Helia or libp2p                   | Filecoin providers serve content over https. The worker is 100 kB, where the reference gateway's is several megabytes, and it starts fetching sooner |
| 4   | One CAR request per path, with single blocks as the fallback                                   | A path and its file arrive in one round trip. Block-by-block retrieval costs one round trip per level of the DAG                                     |
| 5   | The page looks up providers while the service worker installs                                  | On a first visit the two run side by side, so the worker's first request already knows where to fetch                                                |
| 6   | A tab navigation gets bytes only for HTML                                                      | It makes one app serve both websites and file viewers, with no second domain                                                                         |
| 7   | A folder without `index.html` gets the file tree, and `/_fp/browse/` forces it                 | The reading of the request that fits its other lines                                                                                                 |
| 8   | Plain TypeScript, no UI framework, a lazy chunk per viewer                                     | The shell is all a stored website waits for before it shows, so the shell must be small                                                              |
| 9   | Decrypt in the page, and relay bytes through the service worker                                | The key stays in one page's memory. Media elements and frames still get real URLs with range support                                                 |
| 10  | Remove the key from the address bar before any request                                         | A reload, a bookmark, or a copied address can't leak it. The reference viewer does the same                                                          |
| 11  | A decrypted page gets a Content Security Policy that blocks other sites                        | A request to another site would tell it who opened the share                                                                                         |
| 12  | Add byte ranges to `Archive.open` in the encryption package                                    | Without them a video in a share can't seek, and every read decrypts from the file's start                                                            |
| 13  | Everything the app owns lives under `/_fp/`                                                    | A stored site keeps `/assets/` and every other path                                                                                                  |
| 14  | DNSLink on inlined hostnames, resolved over DNS-over-HTTPS in the service worker. No IPNS keys | Requested during the build. A browser can't read TXT records, and two resolvers at once hide one slow or failing resolver                            |
| 15  | A DNSLink name is asked again only on a navigation                                             | Every file of one page load comes from the same version of the site                                                                                  |
| 16  | pdf.js for PDFs, drawn to canvas without a text layer                                          | It reads by range, so the first page shows before the file has downloaded. Text selection is a follow-up                                             |
| 17  | Unit tests against an in-process gateway, and browser tests against the same gateway over HTTP | The retrieval rules are tested without a network, and the service worker, the Worker, and every viewer are tested in a real browser                  |

## Limits and follow-ups

- **sha2-256 only.** A block with another hash, such as blake3, fails as unsupported.
- **No IPNS keys.** `/ipns/{key}` and DNSLink records that point at a key aren't resolved.
- **No `_redirects` file** and no single-page-app fallback for a stored site.
- **Providers of the root only.** The worker asks routing about the root CID, and assumes its providers hold the whole DAG.
- **Share links only.** A wallet owner or a session key can't decrypt here yet. The encryption package has the resolvers for both.
- **No text selection in PDFs**, and no character maps for PDFs that need them.
- **filecoin.page isn't on the Public Suffix List.** Until it is, browsers treat every content origin as one site for cookies with a `Domain` attribute and for storage quotas.
- **Browser links elsewhere still go to inbrowser.link.** The CLI's and filecoin-api's browser links for CARs can point at filecoin.page once it is deployed.
- **No deploy workflow.** A deploy is `pnpm --filter filecoin-page run deploy` by hand, with access to the account that holds the zone.
- **Not checked against live providers in a browser.** The build environment couldn't reach `cid.contact`, so the browser tests run against a local gateway that follows the same specs. The deployed Worker's routes, headers, and redirects were checked with curl.
