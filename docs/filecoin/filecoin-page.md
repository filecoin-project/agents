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

1. **Find providers.** It asks [delegated routing](https://specs.ipfs.tech/routing/http-routing-v1/) at `cid.contact` and `delegated-ipfs.dev` at the same time, and reads each answer as a stream. It asks each router for gateway providers only (`filter-protocols=transport-ipfs-gateway-http`), which leaves Bitswap peers out of the answer. It keeps a provider that lists a [trustless gateway](https://specs.ipfs.tech/http-gateways/trustless-gateway/) on an https DNS address, which is what a browser can fetch. The first usable provider starts the download. The rest arrive as fallbacks. One more origin goes after everything the routers list: the public recursive gateway `trustless-gateway.link`, which fetches from IPFS peers a browser can't reach. Its blocks are verified like any other provider's. It is asked only after every listed provider has failed during the request, so it is never raced against one, and `VITE_FALLBACK_GATEWAYS` replaces it or turns it off.
2. **Fetch one CAR.** For a path, it asks one provider for `/ipfs/{root}/{path}?format=car&dag-scope=entity`, with `entity-bytes` for a range. The answer holds every block from the root to the file's last byte in the order the reader needs them, so resolving a path and reading the file cost one request. Curio answers these requests, as [Retrieval through `/get/{cid}`](retrieval.md) records.
3. **Verify.** It hashes each block with WebCrypto and compares the hash with the CID before any byte of it is used. A block that fails is dropped, and the provider that sent it is moved to the back.
4. **Recover.** If a stream stops, the worker asks again from the byte it stopped at, on the same provider or the next. A provider that doesn't serve CARs gets single block requests, six in flight at a time. The worker learns this from a 200 that isn't a CAR, or from a refused CAR request followed by a block the same provider did serve, and stops asking that provider for CARs. A request that hasn't answered in 1.5 seconds is raced against the next provider.
5. **Remember.** Verified directory and file-structure blocks go to the Cache API, and so do the data blocks of files up to 8 MiB. The provider list is fresh for 10 minutes and usable for a day. A second visit to a small site makes no network request.

A range request from a video player becomes a CAR request for only those bytes. A cancelled download cancels the provider request.

### DNSLink

A host whose first label holds an inlined DNS name serves what that name's [DNSLink](https://dnslink.dev/) record points at. The worker reads the TXT record of `_dnslink.{name}` from two DNS-over-HTTPS resolvers at once, Cloudflare's and Google's, and takes the first answer. It follows a record that points at another DNSLink name, up to four times. It doesn't resolve IPNS keys.

The answer is kept for its TTL, clamped to between one minute and one hour. A navigation after that asks again, waits up to 1.5 seconds, and falls back to the last answer. Requests that aren't navigations never ask, so every file of one page load comes from the same version. A visited site still opens offline.

A name with no usable record gets its own error screen, "No DNSLink record".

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

The shell, `src/app/main.ts`, is plain TypeScript that draws nothing. It is the only script a first visit waits for, and it is about 30 kB. A stored website's first visit loads the shell, starts the service worker, and reloads into the site.

Every screen is React, loaded after the shell decides that a screen is needed: the home page, the file browser, the share forms, and the errors. `src/app/ui.tsx` holds the React root and imports the stylesheet, so React and Tailwind CSS arrive together, about 115 kB and 13 kB compressed. Each viewer is a chunk of its own, fetched when a file of its kind opens.

The components are [shadcn/ui](https://ui.shadcn.com) on [Base UI](https://base-ui.com), added with the shadcn CLI into `src/components/ui`. `components.json` matches `apps/filecoin-app`: the `base-luma` style, lucide icons, Inter, and the Filecoin brand colors as theme tokens in `src/styles.css`. Dark mode follows the system through a media query, because the Content Security Policy forbids the inline script that a class-based switch needs.

The Pierre viewers come from the packages' React entries: `@pierre/trees/react`, `@pierre/diffs/react`, and `@pierre/words/react`. They draw in shadow roots and read their colors from custom properties. `src/styles.css` maps those properties to the theme tokens (`--trees-*-override` under `.fp-tree`, `--diffs-*` under `.fp-code`), so the tree and the code follow the page in light and dark.

One listing per source lives outside React, in `src/app/views/tree.tsx`. On a narrow window the tree is in a sheet that unmounts when it closes, and the folder must not be listed again each time the sheet opens.

| Content      | Drawn by                                                                                                                                                                                                                                                                      |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| File tree    | [`@pierre/trees`](https://trees.software), which draws only the rows in view                                                                                                                                                                                                  |
| Code         | [`@pierre/diffs`](https://diffs.com) with the [`@pierre/highlights`](https://www.npmjs.com/package/@pierre/highlights) tokenizer                                                                                                                                              |
| Markdown     | [`@pierre/words`](https://www.npmjs.com/package/@pierre/words), with code fences highlighted by `@pierre/highlights`, TeX math as SVG set in a bundled STIX Two Math, and `mermaid` fences drawn by [Pele](https://pele.run). Pele loads only for a file that holds a diagram |
| PDF          | [pdf.js](https://mozilla.github.io/pdf.js/), reading the file with range requests                                                                                                                                                                                             |
| Image        | The app's own viewer: wheel and pinch zoom at the pointer, drag to pan, double-click for 100%                                                                                                                                                                                 |
| Video, audio | The browser's player                                                                                                                                                                                                                                                          |

A stored source and a decrypted share give the viewers the same two things: a tree of paths, and a URL that serves each file with range support. No viewer knows which one it has.

## Hosting

A Cloudflare Worker with [static assets](https://developers.cloudflare.com/workers/static-assets/) serves the shell, and never touches content. It answers three kinds of request:

- `/ipfs/{cid}` and `/ipns/{name}` on the apex, with a redirect to the content origin.
- A missing file under `/_fp/`, with a 404. A shell with a 200 in its place could be cached as that file.
- Every other path on every host, with the shell and its Content Security Policy.

`wrangler.jsonc` routes `filecoin.page` and `*.filecoin.page/*` to the Worker. The zone needs a proxied wildcard DNS record. Universal SSL covers one level of subdomain, which is why a content origin is `{cid}.filecoin.page` and not `{cid}.ipfs.filecoin.page`. The first deploy ran by hand on 2026-12-04, from a machine logged in to the personal Cloudflare account that holds the zone. No workflow deploys the app.

## Live checks on 2026-12-04

The app was first built without network access. On 2026-12-04 it ran against the real routers, resolvers, and providers: the gateway code in Node.js, and the built app in Chromium on `{cid}.localhost`. `pnpm test:live` repeats the Node.js part.

| Checked                              | Content                                                                         | Result                                                                                        |
| ------------------------------------ | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Delegated routing                    | `cid.contact` and `delegated-ipfs.dev`                                          | Both answer NDJSON with CORS headers in 0.2 to 0.6 seconds, and both honor `filter-protocols` |
| DNS-over-HTTPS                       | `cloudflare-dns.com` and `dns.google`                                           | Both answer with CORS headers. `docs.ipfs.tech` resolves through its CNAME                    |
| A website on a storage provider      | walletbeat.eth, `bafybeibngr…tyali`, on the Curio PDP node `pdp.lotus.dedyn.io` | Renders in 2 to 3.5 seconds with 70 provider requests. A reload makes none. It opens offline  |
| A folder without `index.html`        | `bafybeie5nq…ho34` on mainnet providers, `bafybeifpcr…oifi` on calibration      | The file tree and the README show in about 1 second                                           |
| Single files                         | A 120 kB JPEG as a UnixFS file and as a raw block                               | The image viewer shows in about 1 second                                                      |
| A large file                         | A 167 MB WebM, `bafybeigagd…dbzi`, on `a-fil-http.aur.lu`                       | Plays 1.5 seconds after the navigation. A seek to 5:00 costs one CAR request for that range   |
| DNSLink on an inlined host           | `peerpad-net`, a CIDv0 root on a Pinata gateway                                 | Renders in about 2 seconds. A reload makes no request                                         |
| Curio, Filebase, and aur.lu gateways | CAR and raw requests                                                            | All answer `dag-scope` and `entity-bytes` CAR requests with CORS headers                      |

The runs found these problems, and each is fixed:

- **Pinata's gateways refuse CAR requests.** They answer `?format=car` with a 401 that has no CORS headers, so the browser reports a network error, and they serve `?format=raw`. The worker asked for a CAR before every file and lost a round trip each time. It now stops asking a provider for CARs after one refusal.
- **A routing answer for a well-known CID was 200 kB.** `delegated-ipfs.dev` lists every Bitswap peer. With `filter-protocols` the same answer is 2 kB.
- **A range request could read through the wrong CAR.** A file with no extension gets its type from its first bytes. A range request that started later looked for those bytes in the CAR of its own range, and read all of it before asking for them. The first bytes now come from a request of their own, and are stored.
- **A request could hang after a slow failure.** When the only provider left took longer than the 1.5 second hedge timer and then failed, the request never ended. It now fails as "Providers did not answer".
- **Path links stopped redirecting after a visit to the home page.** The home page installs a service worker on the apex, and it answered `/ipfs/` and `/ipns/` paths with the shell. It now leaves them to the Worker, and the page redirects too, for browsers that still hold the old worker. The browser tests had opened every page in a fresh profile, so they now open the home page first.
- **A name without a DNSLink record said "Nothing at this path".** It now says "No DNSLink record".
- **A README without an extension wasn't opened.** Folders uploaded from a command line often have one, as the IPFS welcome folder does.
- **A stored site that registers a service worker got the shell as its script.** The browser fetches a worker script past the gateway, so the Worker now answers that request with a 404. A stored site can't have a service worker of its own here, because it would replace the gateway.

The runs also showed what the app can't reach:

- **Most public DNSLink sites have no HTTP provider.** Of 13 names with a record, among them `docs.ipfs.tech`, `ipfs.tech`, `helia.io`, and `specs.ipfs.tech`, only `peerpad.net` and `en.wikipedia-on-ipfs.org` list a trustless gateway, and the second lists it on a plain-http IP address. The rest are held by Kubo nodes that speak Bitswap. On their own they resolve, and then show "No provider found". The recursive gateway that now goes last, `trustless-gateway.link`, is there for them. It answered 5xx from the test environment and timed out from a desktop browser on 2026-12-04, so this path is covered by a unit test and hasn't loaded a real site yet.
- **Records without a `Protocols` field are skipped.** `gateway.octopin.app` lists an https address that way. It answered a CAR request and refused a raw one, so it wasn't added.

The same content was then opened on the deployed `filecoin.page`, which still ran the code from before these fixes. The website, the folder, the image, the video, a Markdown file, and `filecoin.page/ipns/peerpad.net/` all rendered under the deployed Content Security Policy. One thing showed up only there:

- **Cloudflare injected its Web Analytics beacon into the shell**, and the policy blocked it, so every first visit logged one console error. Web Analytics was turned off for the zone the same day, and the shell is served without the script.

## Decision log

| #   | Decision                                                                                                                     | Why                                                                                                                                                                                                                                                                                     |
| --- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | One origin per root CID, as `{cid}.filecoin.page`                                                                            | Sites and shares are isolated by the browser. One label keeps every host inside the free wildcard certificate                                                                                                                                                                           |
| 2   | A service worker is the gateway, and a small Worker serves only the shell                                                    | Verification and decryption happen in the browser, so no server has to be trusted with content or keys                                                                                                                                                                                  |
| 3   | HTTP only: delegated routing and trustless gateways, without Helia or libp2p                                                 | Filecoin providers serve content over https. The worker is 100 kB, where the reference gateway's is several megabytes, and it starts fetching sooner                                                                                                                                    |
| 4   | One CAR request per path, with single blocks as the fallback                                                                 | A path and its file arrive in one round trip. Block-by-block retrieval costs one round trip per level of the DAG                                                                                                                                                                        |
| 5   | The page looks up providers while the service worker installs                                                                | On a first visit the two run side by side, so the worker's first request already knows where to fetch                                                                                                                                                                                   |
| 6   | A tab navigation gets bytes only for HTML                                                                                    | It makes one app serve both websites and file viewers, with no second domain                                                                                                                                                                                                            |
| 7   | A folder without `index.html` gets the file tree, and `/_fp/browse/` forces it                                               | The reading of the request that fits its other lines                                                                                                                                                                                                                                    |
| 8   | A plain TypeScript shell, React with shadcn/ui on Base UI for every screen, a lazy chunk per viewer                          | Amended on 2026-12-04, when the UI moved to shadcn components. The shell is all a stored website waits for before it shows, so the shell stays free of React and CSS                                                                                                                    |
| 9   | Decrypt in the page, and relay bytes through the service worker                                                              | The key stays in one page's memory. Media elements and frames still get real URLs with range support                                                                                                                                                                                    |
| 10  | Remove the key from the address bar before any request                                                                       | A reload, a bookmark, or a copied address can't leak it. The reference viewer does the same                                                                                                                                                                                             |
| 11  | A decrypted page gets a Content Security Policy that blocks other sites                                                      | A request to another site would tell it who opened the share                                                                                                                                                                                                                            |
| 12  | Add byte ranges to `Archive.open` in the encryption package                                                                  | Without them a video in a share can't seek, and every read decrypts from the file's start                                                                                                                                                                                               |
| 13  | Everything the app owns lives under `/_fp/`                                                                                  | A stored site keeps `/assets/` and every other path                                                                                                                                                                                                                                     |
| 14  | DNSLink on inlined hostnames, resolved over DNS-over-HTTPS in the service worker. No IPNS keys                               | Requested during the build. A browser can't read TXT records, and two resolvers at once hide one slow or failing resolver                                                                                                                                                               |
| 15  | A DNSLink name is asked again only on a navigation                                                                           | Every file of one page load comes from the same version of the site                                                                                                                                                                                                                     |
| 16  | pdf.js for PDFs, drawn to canvas without a text layer                                                                        | It reads by range, so the first page shows before the file has downloaded. Text selection is a follow-up                                                                                                                                                                                |
| 17  | Unit tests against an in-process gateway, and browser tests against the same gateway over HTTP                               | The retrieval rules are tested without a network, and the service worker, the Worker, and every viewer are tested in a real browser                                                                                                                                                     |
| 18  | Ask routers for gateway providers only, with `filter-protocols`                                                              | The live answer for a well-known CID shrank from 200 kB to 2 kB, and the page and the worker each fetch it                                                                                                                                                                              |
| 19  | A provider that refuses one CAR and then serves a block gets no further CAR request                                          | Pinata's gateways answer CAR requests with a 401 the browser can't read. Asking before every file cost a round trip each                                                                                                                                                                |
| 20  | The Worker answers a stored site's service worker script with a 404                                                          | A second service worker on the origin would replace the gateway                                                                                                                                                                                                                         |
| 21  | Live checks are a script of their own, `pnpm test:live`, outside CI                                                          | They depend on public content staying where it was on 2026-12-04, so a failure isn't always a bug                                                                                                                                                                                       |
| 22  | `trustless-gateway.link` is the last provider of every root                                                                  | 11 of 13 public DNSLink sites checked are held only by Bitswap peers. A recursive gateway reaches them, and every block is still verified                                                                                                                                               |
| 23  | Cloudflare Web Analytics is off for the zone                                                                                 | The shell's Content Security Policy blocks the injected beacon, and the app collects nothing about its visitors                                                                                                                                                                         |
| 24  | Every test runs on Vitest, as three projects: `unit` in Node.js, `browser` in Vitest Browser Mode, and `e2e` with Playwright | One runner, one assertion style, and the one `apps/filecoin-api` uses. Browser Mode runs a test inside one page, so it runs the unit tests and the components in Chromium. The end-to-end tests cross origins and install service workers, so Playwright still drives them from Node.js |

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
- **Bitswap-only content depends on one public gateway.** Content held only by IPFS peers loads through `trustless-gateway.link` or not at all, and that covers most public DNSLink sites today. [Live checks](#live-checks-on-2026-12-04) has the numbers.
- **A stored site can't register a service worker of its own.**
