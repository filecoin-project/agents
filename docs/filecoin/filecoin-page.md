# filecoin.page design and decisions

filecoin.page is a browser gateway for content stored on Filecoin. It opens a root CID, a DNSLink name, or an encrypted share link. The browser fetches the content from storage providers, checks every block against its CID, and decrypts shares with a key that never leaves the page. The code is in [`apps/filecoin-page`](../../apps/filecoin-page/README.md).

This document explains how the app works and why. The [decision log](#decision-log) lists each choice in the order it was made. The app replaces two earlier apps: the IPFS [service worker gateway](https://github.com/ipfs/service-worker-gateway) and the [Filecoin encryption viewer](https://github.com/FilOzone/filecoin-encryption-viewer). It copies their behavior where that behavior is right, and none of their structure.

## What a visitor sees

| Address                                | Result                                                           |
| -------------------------------------- | ---------------------------------------------------------------- |
| A folder that has an `index.html`      | The folder as a web page, in the tab, with no frame around it    |
| A folder without an `index.html`       | A file tree, with the folder's README open beside it             |
| An HTML file                           | The page                                                         |
| An image                               | A viewer with zoom and pan                                       |
| A video or audio file                  | The browser's player, with seeking                               |
| A source file                          | Highlighted code                                                 |
| A Markdown file                        | The rendered document, with a switch to its source               |
| A PDF                                  | The pages, drawn as they scroll into view                        |
| Any other file                         | Its size and a download button                                   |
| A PieceCID v2 of a CAR                 | The CAR's root, as any of the rows above                         |
| A PieceCID v2 of any other bytes       | The bytes as one file, in the viewer its first bytes pick        |
| A share link (`#v1/{cid}&d=…`)         | The decrypted upload in the same file tree and viewers           |
| An encrypted root CID without its link | A prompt for the share link, and a button for the owner's wallet |

The original request said "folders with index.html should render file tree". A folder with an `index.html` was already assigned to render as a web page, so this document reads that line as "folders without index.html". `/_fp/browse/` shows the file tree for any folder, including one with an `index.html`.

## Addresses

Each root gets an origin of its own, so the browser's same-origin policy keeps one site's storage, host-only cookies, and service worker away from every other site. A cookie set with `Domain=filecoin.page` is shared by all of them until the domain is on the Public Suffix List, as [Limits and follow-ups](#limits-and-follow-ups) says.

| Address                                    | Serves                                                                                                                                                 |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `https://{cid}.filecoin.page/{path}`       | A path under a root CID. The label is the CIDv1 in base32                                                                                              |
| `https://{inlined-name}.filecoin.page/`    | What a DNSLink name points at. `docs.ipfs.tech` is `docs-ipfs-tech`                                                                                    |
| `https://filecoin.page/ipfs/{cid}/{path}`  | A redirect to the CID's origin                                                                                                                         |
| `https://filecoin.page/ipns/{name}/{path}` | A redirect to the name's origin                                                                                                                        |
| `https://p{digest}.filecoin.page/{path}`   | A piece, named by its PieceCID v2. [Pieces](#pieces) has the label's format                                                                            |
| `https://filecoin.page/piece/{pieceCid}`   | A redirect to the piece's origin. `/ipfs/{pieceCid}` redirects there too                                                                               |
| `https://filecoin.page/#v1/{cid}&d=…`      | A share link. The page moves it to `/_fp/share` on the CID's origin, fragment and all                                                                  |
| `https://filecoin.page/`                   | The home page, with one box that takes any of the above                                                                                                |
| `https://filecoin.page/help`               | The help page: every address above, the viewers, shares, pieces, and the errors                                                                        |
| `https://filecoin.page/unlock/{cid}`       | Opens an encrypted upload with the wallet that uploaded it. See [Opening an upload with the owner's wallet](#opening-an-upload-with-the-owners-wallet) |

The help page is on the apex only. On a content origin `/help` belongs to the stored content, so the header of every app screen and the menu of the Verified badge link to the apex.

The app keeps one path prefix for itself on every content origin: `/_fp/`. It holds the service worker (`/_fp/sw.js`), the built assets (`/_fp/assets/`), the JSON endpoints the page calls (`/_fp/api/stat`, `/_fp/api/tree`, and `/_fp/api/providers`, and `/_fp/api/piece` on a piece's origin), the verified bytes of a piece (`/_fp/piece`), the file browser's own address (`/_fp/browse/{path}`), the entry of a share link (`/_fp/share`), and decrypted files (`/_fp/enc/{session}/{path}`). A stored site keeps every other path, `/assets/` included.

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

A later visit never reaches the Worker for content. The service worker answers the navigation itself: with the stored page when the path is a web page, and with its copy of the shell when a viewer should open. The worker keeps that copy in memory. A worker that has just started takes it from the browser's HTTP cache.

## Retrieval

The service worker is the gateway. It has no Helia and no libp2p. It speaks two HTTP protocols and verifies everything it reads.

1. **Find providers.** It asks [delegated routing](https://specs.ipfs.tech/routing/http-routing-v1/) at `cid.contact` and `delegated-ipfs.dev` at the same time, and reads each answer as a stream. It asks each router for gateway providers only (`filter-protocols=transport-ipfs-gateway-http`), which leaves Bitswap peers out of the answer. It keeps a provider that lists a [trustless gateway](https://specs.ipfs.tech/http-gateways/trustless-gateway/) on an https DNS address, which is what a browser can fetch. The first request for a root goes to the first two providers at once, and the one that answers first serves the requests after it. The rest are fallbacks. One more origin goes after everything the routers list: the public recursive gateway `trustless-gateway.link`, which fetches from IPFS peers a browser can't reach. Its blocks are verified like any other provider's. It is asked only after every listed provider has failed during the request, so it is never raced against one, and `VITE_FALLBACK_GATEWAYS` replaces it or turns it off.
2. **Fetch one CAR.** For a path, it asks one provider for `/ipfs/{root}/{path}?format=car&dag-scope=entity`, with `entity-bytes` for a range. The answer holds every block from the root to the file's last byte in the order the reader needs them, so resolving a path and reading the file cost one request. Curio answers these requests, as [Retrieval through `/get/{cid}`](retrieval.md) records.
3. **Verify.** It hashes each block with WebCrypto and compares the hash with the CID before any byte of it is used. A block that fails is dropped, and the provider that sent it is moved to the back.
4. **Recover.** If a stream stops, the worker asks again from the byte it stopped at, on the same provider or the next. A provider that doesn't serve CARs gets single block requests, six in flight at a time. The worker learns this from a 200 that isn't a CAR, or from a refused CAR request followed by a block the same provider did serve, and stops asking that provider for CARs. Once a provider has answered for a root, a request goes to that provider alone, and a request that hasn't answered in 1.5 seconds is raced against the next provider.
5. **Remember.** Verified directory and file-structure blocks go to the Cache API, and so do the data blocks of files up to 8 MiB. The provider list is fresh for 10 minutes and usable for a day. A second visit to a small site makes no network request.

A range request from a video player becomes a CAR request for only those bytes. A cancelled download cancels the provider request.

### DNSLink

A host whose first label holds an inlined DNS name serves what that name's [DNSLink](https://dnslink.dev/) record points at. The worker reads the TXT record of `_dnslink.{name}` from two DNS-over-HTTPS resolvers at once, Cloudflare's and Google's, and takes the first answer. It follows a record that points at another DNSLink name, up to four times. It doesn't resolve IPNS keys.

The answer is kept in memory for its TTL, clamped to between one minute and one hour. A navigation after that asks again, waits up to 1.5 seconds, and then uses the last answer. Requests that aren't navigations never ask, so every file of one page load comes from the same version.

The answer is also stored, so that a visited site opens offline. The stored record is a hint and never an answer, because page script on the origin can write it. A service worker that has just started asks DNS on its first request, a navigation or not, and waits for the answer. It uses the stored record only when no resolver answers. When DNS says the name has no record, the request fails, and the worker forgets the last root in memory and in the store. No later request serves a site its owner took down.

A page that was open before the worker restarted is bound to what DNS says then. If the name changed while the page was open, the page's later requests read the new release. The binding can't be stored, because page script could write it.

A name with no usable record gets its own error screen, "No DNSLink record".

The record is the one part of a load that isn't verified. A resolver that lies can point a name at other content. Every block under the CID it names is still checked.

## Pieces

A PieceCID v2 names the exact bytes of one piece on a storage provider. The gateway opens it without IPFS indexing, which helps when a provider holds the piece and has not announced the CIDs inside it. Hugo decided the rules below on 2026-12-04.

### The piece's address

A PieceCID v2 is 64 characters in base32, one more than a DNS label holds. Every PieceCID v2 starts with the same version, codec, and multihash code, so the label keeps only the multihash digest: `p`, then the digest in base36. The label is 53 to 62 characters long. No CID label starts with `p`, and a DNSLink label always has a hyphen, so a host is one kind and never two. `parsePieceLabel` in `src/shared/piece.ts` reads only the one spelling that `pieceLabel` writes, so a piece has one origin.

The digest holds the padding, the height of the commitment tree, and the root. Padding and height give the size of the piece's bytes, so the gateway knows the size before it asks anyone. [FRC-0069](https://github.com/filecoin-project/FIPs/blob/master/FRCs/frc-0069.md#validity) allows one height for each size, the smallest that holds the data. The gateway reads a digest with a taller tree as no PieceCID.

The address box and the apex take a PieceCID, `/piece/{cid}`, a provider's `/piece/` or `/public/` URL, and an API `/get/` URL. A provider's URL keeps the provider as `?provider={origin}`, and `?network=calibration` limits the lookup to one network. An API `/get/` URL keeps the provider number it names, as `?provider={id}`, which is how the CLI's link works before the piece is indexed. A pasted `filecoin.page/piece/{cid}` link keeps its path and query, as a visit to it does.

A legacy PieceCID v1 (`baga6ea4seaq…`) gets an error that asks for the v2. A v1 names the padded piece and not the size of the bytes, so a download can't be checked against it to the byte. The Worker answers a legacy or malformed `/piece/` address with a 400, and an `/ipfs/` address that names no CID in the same way. A tab gets the shell, which shows the reason on the app's error screen, and any other client gets the reason as text.

### Find a provider

`pieceSources` in `src/piece/lookup.ts` yields providers in this order, and the loader stops at the first one whose bytes match:

1. `GET {api}/get/{pieceCid}?network={network}` on `api.filecoin.io`, which redirects to a provider that holds the piece. A provider number from the link goes along as `&provider={id}`, and the API falls back to that provider when its index has no copy.
2. `GET {api}/v1/{network}/pieces?cid={pieceCid}`, which lists provider ids, and `GET {api}/v1/{network}/providers/{id}` for each one's URL. Removed pieces and inactive providers are skipped.
3. The routers, asked for `transport-filecoin-piece-http` providers of the PieceCID.
4. The `?provider=` hint from the link.

Steps 1 and 2 run for mainnet and then for calibration, or for the one network the link names. A provider that already answered isn't asked again.

The gateway asks a provider for `/public/{pieceCid}` and, after a 404, for `/piece/{pieceCid}`. Curio's source shows `/public/` as the route that serves a piece and `/piece/` as a 301 to it. The API's `/get` redirect still points at `/piece/`, so that path costs two redirects.

### Verify, then serve

The service worker shows nothing from a piece until the whole piece matches its PieceCID. `PieceLoader` in `src/piece/piece.ts` streams the download through the commitment hasher of `@hugomrdias/commp-wasm` and writes it to Cache Storage in 1 MiB chunks. When the last byte arrives, the loader compares the size and the commitment with the PieceCID. A mismatch deletes the chunks and moves to the next provider.

The page polls `/_fp/api/piece` every 400 ms. The poll shows the progress, and it keeps the service worker alive during a long download.

Curio doesn't list `Range` in its allowed CORS headers, so a browser can't ask a provider for part of a piece. The service worker answers range requests from the verified copy.

Page script on the piece's origin can write Cache Storage, so the stored chunks aren't trusted. The service worker keeps a SHA-256 of each chunk in memory and checks a chunk each time it reads one. A chunk that changed ends the response with an error, and the next request downloads the piece again. After the browser restarts the service worker, those hashes are gone. The loader then hashes the stored copy against the PieceCID again before it serves a byte.

### A CAR piece and a raw piece

The loader reads the start of the piece while it downloads. When the bytes parse as a CARv1 from the first byte to the last, with one root whose block is in the piece, the piece is a CAR, and `CarIndexer` records where each block starts.

- **A CAR** opens from the verified piece. The service worker runs the same gateway code as for a root CID, with a block store that reads each block from its offset in the piece and no network. Every block is still checked against its CID.
- **Any other bytes** open as one file. The first bytes pick the media type and the viewer, and an encrypted envelope gets the prompt for its share link.

A CAR piece never leaves its origin on its own, even when the routers list a gateway for its root. Until the whole piece matches its PieceCID, the root is only what the provider's bytes claim. The first version redirected to the root's origin as soon as the CAR's header arrived. A provider could then name any root in the header, and the visitor saw that root's content after following a link to the piece. After the piece is verified, the service worker asks the routers about the root, for up to 5 seconds. When a router lists a gateway for it, the details menu links to the same path under the root CID, where the gateway fetches by path and range. A share gets no such link, and its page doesn't ask about the root, so the root of a share reaches no router.

The Verified badge in the header of the file browser opens a menu of details, on every origin. It says how the content was checked, lists the PieceCID, the root CID, the DNSLink name, and the CID of the open file, each with a copy action, and names the storage providers. The page asks the service worker for the providers at `/_fp/api/providers`, which on a piece's origin, when asked with `?root`, also says whether the routers list the CAR's root. A file inside a CAR piece has two downloads, so the toolbar's download button has a menu beside it: the file, or the whole verified piece. A folder's toolbar offers the piece.

### Size cap

The gateway verifies pieces up to 2 GiB. A larger piece, or a piece larger than the storage the browser offers, gets an error with a link to the provider's own URL, labelled as not verified. The gateway sends a `HEAD` request to find a provider for that link.

### Live checks of pieces on 2026-12-04

The built app ran in Chromium against `api.filecoin.io` and the providers behind it.

| Piece                               | Result                                                     | Time   |
| ----------------------------------- | ---------------------------------------------------------- | ------ |
| A 3 kB raw piece on mainnet         | Verified and shown                                         | 2.4 s  |
| An 11.7 MB CAR of photos on mainnet | Redirected to its root's origin                            | 8 s    |
| A 12 MB CAR on calibration          | Opened from the verified piece, after the mainnet lookup   | 6 s    |
| A 31 MB raw piece                   | Verified and shown                                         | 10.8 s |
| A 325 MB raw piece                  | Verified and shown                                         | 81.6 s |
| An encrypted CAR on calibration     | Redirected to its root's origin, which asks for the link   |        |
| A 2.3 GB piece                      | "Piece too large to verify here", with the provider's link | 3.6 s  |

The two redirects are from before decision 40 changed. Such a CAR now downloads whole and opens from the piece.

## Which response a navigation gets

The service worker decides this for each request:

| Request                                                            | Response                                                      |
| ------------------------------------------------------------------ | ------------------------------------------------------------- |
| A tab navigates to an HTML file, or a folder with `index.html`     | The stored bytes                                              |
| A tab navigates to anything else, or to a path that fails          | The app shell, which opens the viewer, the tree, or the error |
| A tab navigates to a name that says video, PDF, image, or text     | The app shell, with no request for the file's bytes           |
| A page asks for a subresource, or a frame navigates                | The stored bytes, whatever their type                         |
| Any request with `?filename=`, or `?download` unless it is `false` | The stored bytes, as a download                               |
| A folder URL without its trailing slash                            | A redirect to the URL with the slash                          |
| A path that names nothing, on a site with a `_redirects` file      | What the first rule that matches says                         |

This rule is what lets one app be both a website host and a file viewer. An image opened in a tab gets the viewer. The same image in a page's `<img>` gets its bytes.

## Redirects and single-page apps

A site can put a `_redirects` file at its root. The gateway follows the [IPFS web redirects spec](https://specs.ipfs.tech/http-gateways/web-redirects-file/) as Kubo's gateway applies it in [boxo](https://github.com/ipfs/boxo/blob/main/gateway/handler_unixfs_redirects.go). `@helia/verified-fetch`, which the old service-worker gateway used, differs in two ways that this gateway doesn't copy: its patterns aren't anchored, so `/a` also matches `/x/a`, and it serves a 404 rule's page with a 200.

- Rules run only for a path that names nothing. A file or folder that exists is served as it is, so a folder without `index.html` still gets the file tree.
- Each line is `from to [status]`. In `from`, `:name` matches one segment and a trailing `*` matches the rest, which `to` names as `:splat`. The first rule that matches wins.
- Status 200 serves `to` at the requested address. A rewrite isn't matched again, so a missing target is a 404.
- Status 301, the default, and 302, 303, 307, and 308 redirect. The request's query goes with the redirect, and its values win over the target's. An `ipfs://` or `ipns://` target goes through the apex to its own origin.
- Status 404, 410, and 451 serve `to` with that status.
- A file over 64 KiB, or with a line that breaks the format, fails every missing path with a 500 and an error screen that names the line. Paths that exist still open.

A single-page app opts in with `/* /index.html 200`, and a custom 404 page with `/* /404.html 404`. The gateway serves no `404.html` and no `index.html` for a missing path on its own. A site then behaves the same here as on any other IPFS subdomain or DNSLink gateway.

`src/shared/redirects.ts` parses the file and matches paths. The service worker reads the file once for each site root, when a path first names nothing. At the root CID it looks the name up in the root's block, which the request has already read, so a site without the file costs no request. The rules of a DNSLink name are kept for the root it points at, so a new release brings its own rules.

Three places apply the rules:

- **A request for content.** It gets the redirect, or the target's bytes with the rule's status.
- **`/_fp/api/stat`.** The shell asks it about the path in the address bar. It answers with the target's stat, or with `{ redirect }`, which the shell follows. A navigation to a name that says image or video first asks whether the root has a `_redirects` file, from the root's block, without reading it. Without one it gets the shell without a lookup. With one it reads the path's metadata: a file gets the shell, and a missing path gets the rule's status and not a 200.
- **A share.** The page that holds the key applies the folder's own `_redirects` to a path that names nothing. A redirect stays under the share's `/_fp/enc/{session}/` prefix. A rule that leads to another site gets a 404, because following it would tell that site who opened the share.

## Encrypted shares

A share link names an encrypted root CID and carries a Keysmith Grant, as [Encryption with FEE and Keysmith](encryption.md) describes. The app opens it with [`@filecoin-project/encryption`](../../packages/encryption/README.md):

1. The apex page moves the link to the CID's own origin. The fragment moves with it and never reaches a server.
2. The shell takes the link out of the address bar and removes the key (`&k=`) from the fragment. That runs before the shell makes a request or waits for anything, so a reload, the history, and a copied address don't carry the key. The key is in the fragment, which a browser never sends to a server. A reload asks for the Access key and says why.
3. The envelope is fetched like any other file: found through routing, fetched as CAR ranges, and verified block by block.
4. `openArchive` decrypts the upload's metadata, which lists every file. The first 256 KiB of the envelope are fetched once, so a small upload opens with one request.
5. Each file is served at `/_fp/enc/{session}/{path}`. The service worker forwards a request for that path to the page that holds the session, and to no other page, over a `MessageChannel`, and the page answers with the decrypted byte range. The page decrypts one chunk per pull, so a slow reader slows the decryption instead of filling memory.

The key stays in the page that opened the link. The service worker handles decrypted bytes, and never the key. Closing the page ends the session, and its URLs stop working.

Four rules protect the person who opens a share:

- **File names stay out of the address bar.** The address stays the share link, without its key, whatever file is open.
- **A decrypted web page runs no script and loads nothing from other sites.** Every decrypted response carries a Content Security Policy that allows only the share's own files, turns scripts off, and sandboxes any document made from it. The viewer's frame has the same sandbox. A script in a same-origin frame could reach the viewer around it and make requests to other sites through it, and any such request would tell that site who opened the share. The policy covers an SVG as well as an HTML page, and a file opened in a tab of its own.
- **A link inside a decrypted site stays inside the share.** A link to `/about/` would move the frame out of `/_fp/enc/`, so the service worker redirects the frame back under the share's prefix.
- **Markdown in a share loads no remote images**, for the same reason. That covers an image node in a Mermaid diagram.
- **A `_redirects` rule can't send the frame out of the share.** Rules work inside the share, and a rule that leads to another site gets a 404.

`archive.open(path, { offset, length })` is new in the encryption package. It decrypts only the leaves a range overlaps, which is what lets a video in a share seek.

### Opening an upload with the owner's wallet

An owner can open their own upload without a share link. The prompt for the link on a root CID's origin has an **Open with your wallet** button, which goes to `https://filecoin.page/unlock/{cid}`. That page, in `src/app/unlock.tsx` and `src/app/owner.ts`, runs these steps:

1. It fetches the root with a `Gateway` of its own, in the page, and checks every block against its CID. The root must be the envelope alone: the file itself, or a folder that holds only `encrypted.fee`. A folder's listing must end untruncated, because a listing cut at its budget can show one entry and leave out the rest.
2. It reads the envelope's header and shows the owner that `foc/own` names. It also starts to look up the owner's data sets on mainnet and calibration through the Filecoin API's `/v1/{network}/data-sets?owner=`, for the commitment (`foc/kc`) they record for the envelope's group key id.
3. It lists the browser's wallets with [EIP-6963](https://eips.ethereum.org/EIPS/eip-6963), or `window.ethereum` when none answers within 400 ms. It keeps listening, so a wallet that loads late still joins the list. The visitor picks one, and the page asks it for its accounts with viem. An account other than the owner gets an error before anything is signed.
4. `ownerKeyResolver` asks the wallet to sign `GroupKey`. With the commitment it asks once, and Keysmith checks the derived key against the commitment. Without one it asks twice, and Keysmith compares the two signatures to check that the wallet signs deterministically. `openArchive` then decrypts the upload's metadata with the piece key.
5. `createShare` writes an open share link for `https://{cid}.filecoin.page/_fp/share`, and the page replaces itself with it. From there the share path above takes over.

`createShare` derives the key again, so Keysmith asks for the signatures again. `rememberSignatures` in `src/app/wallet.ts` gives the wallet each message once with a commitment, or twice without, and answers later requests with the first signature. The wallet asks once in all, or twice, and every real signature still reaches Keysmith's check.

The commitment comes from the API, so the page treats it as a hint. A lookup that fails, takes more than 4 seconds, or finds networks that disagree gives none, and the wallet signs twice. A commitment that doesn't match the key fails as Keysmith's `commitment-mismatch`. The page then asks for one more signature and compares the two, so a wrong commitment costs a prompt and no more. A wallet that signs another way each time still fails that comparison.

The `GroupKey` signature is the root of every key under its group key, as [FilOzone/synapse-sdk#1110](https://github.com/FilOzone/synapse-sdk/issues/1110) describes. Anyone who gets it can read every upload under that group key. These rules keep it on the apex:

- **Only the apex asks for it.** A stored site on `{cid}.filecoin.page` can run its own script, and its wallet prompt would also name filecoin.page. The help page tells visitors to sign only on filecoin.page itself.
- **The apex sends `Cross-Origin-Opener-Policy: same-origin` and `frame-ancestors 'none'`.** A content origin that opens the apex in a popup keeps no handle on it, and no page can frame it to disguise the click that starts a signature.
- **The link goes only to an envelope stored alone.** The share link carries the piece key to the root's origin. A folder with an `index.html` beside a copy of someone's `encrypted.fee` would run a script on that origin, and the script could read the key. The unlock page refuses such a folder, so no stored script runs where the key lands.
- **The key has to open the upload before any link is written.** The envelope's header isn't authenticated. A header copied from upload A with upload B's salt would make the wallet derive B's key. `openArchive` checks the chunk tags, which fail for a forged header, so B's key never reaches a link.

A wallet needs a secp256k1 key of its own that signs with RFC 6979, such as MetaMask or a Ledger. Keysmith refuses a smart contract wallet's signature as `invalid-signature`, and a wallet whose two signatures differ as `non-deterministic-signer`. The unlock page says which one happened. The signing domain names no chain, so the wallet's network doesn't matter. An upload inside a piece opens with its share link only, because the piece's root has no origin of its own that the unlock page could check.

## The viewers

The shell, `src/app/main.ts`, is plain TypeScript that draws nothing. It is the only script a first visit waits for, and it is about 30 kB. A stored website's first visit loads the shell, starts the service worker, and reloads into the site.

Every screen is React, in chunks the shell loads on its own: the home page, the file browser, the share forms, and the errors. `src/app/ui.tsx` holds the React root and imports the stylesheet, so React and Tailwind CSS arrive together, about 115 kB and 13 kB compressed. Each viewer is a chunk of its own, fetched when a file of its kind opens. The file browser fetches the chunk before it changes the pane, so the viewer never suspends. React keeps a `Suspense` fallback on the screen for 300 ms once it has shown one, and a cached chunk would wait that long too. The shell starts to load the file browser as soon as the service worker controls the page, while the provider answers the first request. A stored website's first visit fetches those 130 kB unused.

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
- Every other path on every host, with the shell and its Content Security Policy. The apex's shell also gets `Cross-Origin-Opener-Policy: same-origin`, and `frame-ancestors 'none'` in its policy. A tab that navigates to a root CID's host also gets two `Link` headers that preload the router lookups, so the lookups start before the shell's script has loaded. The service worker's own request for the shell gets none, so a later visit preloads nothing.

`wrangler.jsonc` routes `filecoin.page` and `*.filecoin.page/*` to the Worker. The zone needs a proxied wildcard DNS record. Universal SSL covers one level of subdomain, which is why a content origin is `{cid}.filecoin.page` and not `{cid}.ipfs.filecoin.page`. The first deploy ran by hand on 2026-12-04, from a machine logged in to the personal Cloudflare account that holds the zone. Since then the `filecoin-page` workflow deploys on a push to `main`, with a token for that account in the `fil-page-production` environment.

## Live checks on 2026-12-04

On 2026-12-04 the app ran against the real routers, resolvers, and providers, and then on the deployed `filecoin.page`. A website, a folder, single files, a 167 MB video, and a DNSLink name all rendered. No test in the repository depends on the network, so these checks aren't repeated automatically.

Three findings still shape the design:

- **Pinata's gateways refuse CAR requests** and serve raw blocks. The worker stops asking a provider for CARs after one refusal.
- **`delegated-ipfs.dev` lists every Bitswap peer.** With `filter-protocols`, a 200 kB routing answer is 2 kB.
- **Most public DNSLink sites have no HTTP provider.** Of 13 names with a record, only `peerpad.net` and `en.wikipedia-on-ipfs.org` listed a trustless gateway. The rest load through the fallback gateway or show "No provider found".

## Load times against the two apps it replaces

On 2026-12-04 the deployed filecoin.page was timed against [inbrowser.link](https://inbrowser.link), which runs the IPFS service worker gateway, and against [viewer.filecoin.cloud](https://viewer.filecoin.cloud), which runs the Filecoin encryption viewer. [`test/e2e/bench.ts`](../../apps/filecoin-page/test/e2e/bench.ts) opens the same content on each site in headless Chromium. Each run starts a browser with an empty profile, visits once (cold), and visits again in the same profile (warm). The numbers are medians of 7 runs from a cloud machine in the United States, so they compare the sites with each other and don't predict a visitor's own connection. No visit failed. Run `node test/e2e/bench.ts 7` from `apps/filecoin-page` to repeat them.

The first run found filecoin.page behind on single files and on shares. Five changes went in the same day, and the second run measured them on the deployed app. "Content" is the time from the navigation until the content is on the screen: the site's heading, the folder's file names, the decoded image, a video that can play, or the share's decrypted file names. Each cell is the cold visit, then the warm one.

| Content                                         | filecoin.page, first run | filecoin.page, second run | The other site, second run |
| ----------------------------------------------- | ------------------------ | ------------------------- | -------------------------- |
| Website, walletbeat `bafybeibngr…tyali`         | 2.01 s, 0.24 s           | 2.06 s, 0.26 s            | 2.44 s, 0.29 s             |
| Folder, the showcase `bafybeie4wf…72ne`         | 2.18 s, 0.22 s           | 2.00 s, 0.25 s            | 1.79 s, 0.09 s             |
| Image, 120 kB JPEG `bafkreigh2a…52zy`           | 2.15 s, 0.41 s           | 1.33 s, 0.14 s            | 1.62 s, 0.13 s             |
| Video, 167 MB WebM `bafybeigagd…dbzi`, can play | 1.71 s, 0.41 s           | 1.79 s, 0.15 s            | 2.39 s, 0.37 s             |
| The same video, seek to 5:00                    | 1.55 s, 0.45 s           | 0.89 s, 0.53 s            | 2.11 s, 1.11 s             |
| Encrypted share, the demo `bafybeia6ko…ypb4`    | 2.65 s, 1.01 s           | 2.20 s, 0.53 s            | 2.47 s, 0.32 s             |

The other site is inbrowser.link for every row but the share, where it is viewer.filecoin.cloud. The seek time starts when the player is told to seek.

Requests and transfer of the cold visit, in the second run:

| Content                    | filecoin.page        | The other site       |
| -------------------------- | -------------------- | -------------------- |
| Website                    | 157 requests, 2.4 MB | 178 requests, 2.0 MB |
| Folder                     | 59 requests, 2.8 MB  | 18 requests, 0.2 MB  |
| Image                      | 25 requests, 0.6 MB  | 16 requests, 0.5 MB  |
| Video, until it can play   | 29 requests, 0.9 MB  | 240 requests, 56 MB  |
| Video, until the seek ends | 33 requests, 12 MB   | 674 requests, 169 MB |
| Encrypted share            | 46 requests, 1.5 MB  | 28 requests, 0.6 MB  |

A warm visit made no network request on filecoin.page, except one for the apex page when a share link opens.

Two rows don't compare the same work:

- **The folder.** filecoin.page draws the tree and the rendered README, with its 1600 pixel photo. inbrowser.link draws a plain listing.
- **The share.** viewer.filecoin.cloud opens only the CID of `encrypted.fee` itself, `bafkreigufh…ybfq`. It answers the folder root that filecoin.page takes with "This link doesn't point to a filecoin-pin encrypted share". It lists the files, and filecoin.page also renders the README.

### What the first run found

- **A viewer mounted 0.3 seconds late.** On a warm visit the image's bytes were in the page 0.1 seconds after the navigation, and the `<img>` mounted at 0.4 seconds. The viewers were `React.lazy` chunks under a `Suspense` boundary, and React keeps a fallback on the screen for at least 300 ms once it has shown one. A share paid the wait twice, for the tree and for the Markdown viewer.
- **The cold chain was serial.** For the image: the shell arrived at 0.3 seconds, its two scripts at 0.5 seconds, the routers answered at 0.8 seconds, the provider answered `stat` at 1.7 seconds, and only then did the page ask for React, the stylesheet, and the viewer.
- **One provider was asked, and a second only after 1.5 seconds.** For the image that provider, `a-fil-http.aur.lu`, took 0.85 seconds.
- **The first paint Chromium reports came at 1.2 to 1.7 seconds**, against 0.2 seconds on inbrowser.link. The loading mark faded in after 350 ms, and Chromium doesn't count that fade as a paint.

### What changed

1. **A viewer mounts without a `Suspense` fallback.** The file browser fetches the viewer's chunk before it changes the pane, and the tree's chunk before it draws the tree.
2. **The first request for a root races two providers.** The winner serves the requests after it. `HEDGE_MS` still adds a provider when one is slow.
3. **The file browser loads while the provider answers.** The shell imports it as soon as the service worker controls the page, and no longer waits for `stat`.
4. **The Worker preloads the router lookups.** A navigation to a root CID's host gets `Link: rel=preload` headers for both routers. The page's lookup sends no `Accept` header, so the browser answers it from the preload.
5. **The loading mark shows after 100 ms**, not 350 ms.

### What the second run shows

- **Single files are level with inbrowser.link or ahead.** The image shows 0.8 seconds sooner cold and 0.27 seconds sooner warm. A warm video can play at 0.15 seconds, where it took 0.41 seconds.
- **A seek takes 0.89 seconds, where it took 1.55 seconds.** One run in seven took 5 seconds, cold and warm, and that isn't explained yet.
- **The share opens 0.45 seconds sooner cold and in half the time warm.** It is now ahead of viewer.filecoin.cloud cold, and 0.2 seconds behind warm. The redirect from the apex to the CID's origin is part of that warm gap.
- **The website didn't change**, and stays 16% ahead of inbrowser.link. Its first visit now fetches the file browser without using it: 12 more requests and 0.3 MB.
- **The folder is 0.2 seconds faster cold and still 0.2 seconds behind a plain listing.** Its time is the README and its photo.
- **Chromium's first paint is at 0.7 to 1.1 seconds.** The page that paints is now the file browser's frame, which arrives before the content.
- **Video is where the designs differ most.** filecoin.page asks for the byte range the player wants. inbrowser.link fetches the file block by block and had moved 56 MB before the video could play.

## Decision log

| #   | Decision                                                                                                                                  | Why                                                                                                                                                                                                                                                                                     |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | One origin per root CID, as `{cid}.filecoin.page`                                                                                         | Sites and shares are isolated by the browser. One label keeps every host inside the free wildcard certificate                                                                                                                                                                           |
| 2   | A service worker is the gateway, and a small Worker serves only the shell                                                                 | Verification and decryption happen in the browser, so no server has to be trusted with content or keys                                                                                                                                                                                  |
| 3   | HTTP only: delegated routing and trustless gateways, without Helia or libp2p                                                              | Filecoin providers serve content over https. The worker is 146 kB, 41 kB compressed, where the reference gateway's is several megabytes, and it starts fetching sooner                                                                                                                  |
| 4   | One CAR request per path, with single blocks as the fallback                                                                              | A path and its file arrive in one round trip. Block-by-block retrieval costs one round trip per level of the DAG                                                                                                                                                                        |
| 5   | The page looks up providers while the service worker installs                                                                             | On a first visit the two run side by side, so the worker's first request already knows where to fetch                                                                                                                                                                                   |
| 6   | A tab navigation gets bytes only for HTML                                                                                                 | It makes one app serve both websites and file viewers, with no second domain                                                                                                                                                                                                            |
| 7   | A folder without `index.html` gets the file tree, and `/_fp/browse/` forces it                                                            | The reading of the request that fits its other lines                                                                                                                                                                                                                                    |
| 8   | A plain TypeScript shell, React with shadcn/ui on Base UI for every screen, a lazy chunk per viewer                                       | Amended on 2026-12-04, when the UI moved to shadcn components. The shell is all a stored website waits for before it shows, so the shell stays free of React and CSS                                                                                                                    |
| 9   | Decrypt in the page, and relay bytes through the service worker                                                                           | The key stays in one page's memory. Media elements and frames still get real URLs with range support                                                                                                                                                                                    |
| 10  | Remove the key from the address bar before the shell makes a request                                                                      | A reload, a bookmark, or a copied address can't leak it. The reference viewer does the same                                                                                                                                                                                             |
| 11  | A decrypted page gets a Content Security Policy that blocks other sites                                                                   | A request to another site would tell it who opened the share                                                                                                                                                                                                                            |
| 12  | Add byte ranges to `Archive.open` in the encryption package                                                                               | Without them a video in a share can't seek, and every read decrypts from the file's start                                                                                                                                                                                               |
| 13  | Everything the app owns lives under `/_fp/`                                                                                               | A stored site keeps `/assets/` and every other path                                                                                                                                                                                                                                     |
| 14  | DNSLink on inlined hostnames, resolved over DNS-over-HTTPS in the service worker. No IPNS keys                                            | Requested during the build. A browser can't read TXT records, and two resolvers at once hide one slow or failing resolver                                                                                                                                                               |
| 15  | A DNSLink name is asked again only on a navigation, and a page keeps the root its document was loaded from                                | Every file of one page load comes from the same version of the site, also when a fresh answer lands in the middle of the load                                                                                                                                                           |
| 16  | pdf.js for PDFs, drawn to canvas without a text layer                                                                                     | It reads by range, so the first page shows before the file has downloaded. Text selection is a follow-up                                                                                                                                                                                |
| 17  | Unit tests against an in-process gateway, and browser tests against the same gateway over HTTP                                            | The retrieval rules are tested without a network, and the service worker, the Worker, and every viewer are tested in a real browser                                                                                                                                                     |
| 18  | Ask routers for gateway providers only, with `filter-protocols`                                                                           | The live answer for a well-known CID shrank from 200 kB to 2 kB, and the page and the worker each fetch it                                                                                                                                                                              |
| 19  | A provider that refuses one CAR and then serves a block gets no further CAR request                                                       | Pinata's gateways answer CAR requests with a 401 the browser can't read. Asking before every file cost a round trip each                                                                                                                                                                |
| 20  | The Worker answers a stored site's service worker script with a 404                                                                       | A second service worker on the origin would replace the gateway                                                                                                                                                                                                                         |
| 21  | No test depends on the network. The live checks script, `pnpm test:live`, was removed                                                     | Its checks read public content that was on providers on 2026-12-04, so they would fail when that content moved                                                                                                                                                                          |
| 22  | `trustless-gateway.link` is the last provider of every root                                                                               | 11 of 13 public DNSLink sites checked are held only by Bitswap peers. A recursive gateway reaches them, and every block is still verified                                                                                                                                               |
| 23  | Cloudflare Web Analytics is off for the zone                                                                                              | The shell's Content Security Policy blocks the injected beacon, and the app collects nothing about its visitors                                                                                                                                                                         |
| 24  | Every test runs on Vitest, as three projects: `unit` in Node.js, `browser` in Vitest Browser Mode, and `e2e` with Playwright              | One runner, one assertion style, and the one `apps/filecoin-api` uses. Browser Mode runs a test inside one page, so it runs the unit tests and the components in Chromium. The end-to-end tests cross origins and install service workers, so Playwright still drives them from Node.js |
| 25  | The file browser fetches a viewer's chunk before it draws the viewer                                                                      | React shows a `Suspense` fallback for at least 300 ms. A warm image showed at 0.41 seconds with the wait, and at 0.16 seconds without it                                                                                                                                                |
| 26  | The first request for a root races two providers                                                                                          | The routers' order says nothing about speed. Two requests cost one aborted request per root, and every request after the first goes to the winner                                                                                                                                       |
| 27  | The shell loads the file browser before it knows that a screen is needed                                                                  | It overlaps the provider's first answer. A stored website's first visit downloads 130 kB that it doesn't use, once                                                                                                                                                                      |
| 28  | The Worker preloads the router lookups with `Link` headers, for tab navigations only                                                      | The lookups start with the response headers, not after the shell's script. The service worker's copy of the shell gets no header, so a warm visit stays off the network                                                                                                                 |
| 29  | Nothing read from Cache Storage is trusted                                                                                                | Page script on a content origin can write it. A stored block is hashed again, a stored DNSLink record and a stored provider list are hints that DNS and the routers replace, and the shell and its assets come from the HTTP cache, which no page can write                             |
| 30  | A decrypted web page runs no script                                                                                                       | A script in a same-origin frame can reach the viewer and, through it, other sites. An opaque-origin frame would stop that, but the service worker doesn't answer its requests, so the share's own files wouldn't load                                                                   |
| 31  | A stored DNSLink record is a hint, and a request waits for DNS before it uses one. A page sends the worker no DNSLink answer              | Page script can send a message and write the store. A stored page could otherwise hold the name on its own CID for as long as visitors keep coming back                                                                                                                                 |
| 32  | A raw block request runs under a signal of its own and counts its readers                                                                 | Two requests share one download. A cancelled video seek no longer fails another request that waits on the same block                                                                                                                                                                    |
| 33  | One provider's 404 ends a CAR plan only for a guessed path                                                                                | A directory's `index.html` is a guess, and asking every provider for it costs time. A real path that one provider has lost is asked of the next one                                                                                                                                     |
| 34  | A piece gets an origin of its own: `p` and the multihash digest in base36                                                                 | A PieceCID v2 is one character too long for a DNS label in base32. The digest alone fits, and one piece has one origin, as one root has                                                                                                                                                 |
| 35  | Providers of a piece come from the API's `/get`, then the API's index, then the routers, then the link's `?provider=`                     | Hugo's order. The API knows which providers hold a piece without IPFS indexing. A hint in a link is the least trusted source, and a wrong one costs only a failed download                                                                                                              |
| 36  | The gateway asks a provider for `/public/{pieceCid}` first, and for `/piece/{pieceCid}` after a 404                                       | Curio serves pieces at `/public/` and redirects `/piece/` to it. Asking `/public/` saves a redirect, and the fallback covers providers on an older version                                                                                                                              |
| 37  | A piece downloads whole and is verified before any byte is shown                                                                          | A commitment proves the whole piece and no part of it. Providers also refuse the `Range` header from a browser                                                                                                                                                                          |
| 38  | The verified piece lives in Cache Storage as 1 MiB chunks, each checked by SHA-256 on every read                                          | A 2 GiB piece doesn't fit in memory. Page script can write Cache Storage, so a chunk is trusted only while it matches the hash that the service worker holds in memory                                                                                                                  |
| 39  | The cap is 2 GiB. A larger piece gets the provider's own link, labelled as not verified                                                   | Hugo's number. Above it the download and the browser's storage quota become the common failure                                                                                                                                                                                          |
| 40  | A CAR piece always opens from the verified piece. When a router lists a gateway for its root, the details menu links to the root's origin | Hugo's choice on 2026-12-04, after review of PR 200. It replaces his first rule, a redirect to the root's origin. The redirect acted on the CAR header before the piece was verified, so a provider could send the visitor to a root that isn't in the piece                            |
| 41  | A legacy PieceCID v1 gets an error that asks for the v2                                                                                   | A v1 doesn't carry the size of the bytes, so a download can't be checked to the byte                                                                                                                                                                                                    |
| 42  | The CLI's and the API's piece links stay as they are                                                                                      | Hugo's decision on 2026-12-04                                                                                                                                                                                                                                                           |
| 43  | `_redirects` follows the IPFS spec as boxo applies it, with no implicit `404.html` and no guessed single-page-app fallback                | Hugo's choice on 2026-12-04. A site behaves the same as on other IPFS gateways, and a missing file never gets HTML with a 200                                                                                                                                                           |
| 44  | A share applies its folder's `_redirects`, and a rule that leads to another site gets a 404                                               | Following it would tell that site who opened the share                                                                                                                                                                                                                                  |
| 45  | The owner opens an upload with a wallet on the apex, which writes a share link for the root's origin                                      | Hugo asked for the owner's flow on 2026-12-04. The rest of the share path stays as it is, and the signature that roots the group key is asked for only on an origin that runs no stored script                                                                                          |
| 46  | Wallets are found with EIP-6963 and asked through viem, without wagmi or WalletConnect                                                    | Extension wallets cover the owners who upload today. WalletConnect needs a project id and sends every request through its relay                                                                                                                                                         |
| 47  | A wallet opens only an envelope stored alone, and only after the key opens the metadata                                                   | A stored script on the root's origin could read the key from the share link, and a forged header could ask for another upload's key                                                                                                                                                     |
| 48  | The unlock page reads the owner's `foc/kc` from the Filecoin API, so the wallet signs once                                                | Hugo's choice on 2026-12-05. The commitment only checks a key, so a wrong one from the API costs a second signature and never a wrong key                                                                                                                                               |

## Limits and follow-ups

- **A piece shows nothing until it is verified.** A 325 MB piece took 82 seconds. Video in a piece can't start before the download ends.
- **A piece download doesn't resume.** When the browser stops the service worker during a download, the next request starts from zero.
- **A stored piece is hashed again after each service worker restart.** The hasher reads about 170 MB a second in Node.js.
- **An indexed CAR piece downloads whole before it shows anything.** Opening the root CID instead fetches only what a path needs.
- **A CAR piece with several roots opens as one file.** The gateway serves a CAR as content only when it has one root and holds that root's block.
- **The API's `/get` redirect goes through `/piece/`.** It costs one more redirect than `/public/`, until the API points at `/public/`.
- **The check for free storage uses the browser's estimate.** A download can still fail for lack of room, with the same error and the same link to the provider's copy.
- **A piece above 2^52 bytes has no address.** The gateway reads sizes as JavaScript numbers.

- **sha2-256 only.** A block with another hash, such as blake3, fails as unsupported, before any provider is asked.
- **No IPNS keys.** `/ipns/{key}` and DNSLink records that point at a key aren't resolved.
- **Providers of the root only.** The worker asks routing about the root CID, and assumes its providers hold the whole DAG.
- **Only the owner's wallet opens an upload.** A session key can't decrypt here, and an upload can't be shared to another wallet's address: Keysmith wraps a key to a secp256k1 public key, and a browser wallet can't unwrap it. Each visit asks for the signature again. A "remember this browser" option could keep a Grant for a key in the apex's storage.
- **No text selection in PDFs**, and no character maps for PDFs that need them.
- **filecoin.page isn't on the Public Suffix List.** Until it is, browsers treat every content origin as one site for cookies with a `Domain` attribute and for storage quotas.
- **Browser links elsewhere still go to inbrowser.link.** The CLI's and filecoin-api's browser links for CARs can point at filecoin.page now that it is deployed.
- **One video seek in seven took 5 seconds.** [Load times against the two apps it replaces](#load-times-against-the-two-apps-it-replaces) has the measurements. The cause isn't known.
- **No preview deploys.** A preview URL on `workers.dev` has no wildcard subdomains, so a pull request can't be opened on a content origin before it merges.
- **Bitswap-only content depends on one public gateway.** Content held only by IPFS peers loads through `trustless-gateway.link` or not at all, and that covers most public DNSLink sites today. [Live checks](#live-checks-on-2026-12-04) has the numbers.
- **A stored site can't register a service worker of its own.**
- **A decrypted web page runs no script.** A site that needs JavaScript shows only its HTML and CSS when it is opened from a share.
- **A share link pasted with its content host and no path opens at `/`.** `https://{cid}.filecoin.page/#v1/…` still works, but only links made through the apex or the address box use `/_fp/share`. A root that holds an envelope under its usual name opens in the shell at `/`.
- **A stored page can write this origin's Cache Storage.** It can't make the gateway show wrong content, because every stored block is checked again. It can replace the stored provider list of its own origin, which costs speed and nothing else, and it can't hold a DNSLink name on an old version, because a stored record is used only when no DNS resolver answers.
