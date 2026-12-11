/**
 * The service worker: a verifying IPFS gateway for one origin.
 *
 * On `{cid}.filecoin.page`, and on the host of a DNSLink name, it answers
 * every request under the root CID from storage providers, checking each block
 * against its CID. A navigation gets the stored bytes when they are a web
 * page, and the app shell when a viewer should open instead. Decrypted files
 * are relayed from the page that holds the key, so no key ever reaches the
 * worker.
 *
 * On a piece's origin it downloads the whole piece, checks it against its
 * PieceCID, and then serves it from the checked copy: a CAR through the same
 * gateway, with the piece as its only source of blocks, and anything else as
 * one file.
 *
 * @see https://developer.mozilla.org/en-US/docs/Web/API/Service_Worker_API
 * @module
 */

import { type Cid, equalCidBytes, parseCid } from '@filecoin-project/unixfs/cid'
import { RetrievalError, STATUS } from '../ipfs/errors.ts'
import { Gateway } from '../ipfs/gateway.ts'
import { type ByteStore, Network } from '../ipfs/network.ts'
import { asksDownload, parseSiteHost, pathSegments } from '../shared/address.ts'
import { ALLOW_HTTP, FALLBACK_GATEWAYS, ROUTERS } from '../shared/config.ts'
import { typeFromName, viewerKind } from '../shared/media.ts'
import {
  ASSETS_PREFIX,
  BROWSE_PREFIX,
  ENCRYPTED_PREFIX,
  ENVELOPE_NAME,
  PIECE_PATH,
  PIECE_RAW_PATH,
  PROVIDERS_PATH,
  PROVIDERS_ROOT_PARAM,
  type ProvidersMessage,
  type ProvidersReply,
  SHARE_PATH,
  STAT_PATH,
  type StatReply,
  TREE_PATH,
  type TreeLine,
} from '../shared/protocol.ts'
import { currentLinkCid, resolveSiteLink } from './dnslink.ts'
import {
  apiError,
  failure,
  fileResponse,
  json,
  namesNothing,
  openRanged,
  type Root,
  statFile,
  statusOf,
} from './http.ts'
import {
  createPieceService,
  openPiece,
  PIECE_CACHE,
  pieceFileStat,
} from './piece.ts'
import { contentByRule, hasRulesFile, statByRule } from './redirects.ts'
import { encryptedBase, relay } from './relay.ts'
import { loadShell, shell } from './shell.ts'

declare const self: ServiceWorkerGlobalScope

/**
 * The cache of blocks and provider lists. Page script on a content origin
 * can write it, so nothing read from it is trusted: a block is hashed again,
 * and a DNSLink record is read only as an offline fallback when no DNS
 * resolver answers. The shell and its assets are not kept here for the same
 * reason. They come from the browser's HTTP cache, which no page can write.
 */
const DATA_CACHE = 'fp-data-v1'

/** What this origin serves, or `undefined` on the apex. */
const site = parseSiteHost(self.location.host)

/** Blocks and provider lists in the Cache API, which holds binary bodies without copying them through JSON. */
const store: ByteStore = {
  async get(key) {
    const cache = await caches.open(DATA_CACHE)
    const response = await cache.match(`/_fp/data/${key}`)
    return response == null
      ? undefined
      : new Uint8Array(await response.arrayBuffer())
  },
  async set(key, bytes) {
    const cache = await caches.open(DATA_CACHE)
    await cache.put(`/_fp/data/${key}`, new Response(bytes as BodyInit))
  },
  async delete(key) {
    const cache = await caches.open(DATA_CACHE)
    await cache.delete(`/_fp/data/${key}`)
  },
}

/** The gateway of this origin. On a piece's origin it is replaced by one that reads the checked piece. */
let gateway = new Gateway(
  new Network({
    routers: ROUTERS,
    store,
    allowHttp: ALLOW_HTTP,
    fallbacks: FALLBACK_GATEWAYS,
  })
)

/** Cached result of {@link holdsEnvelope} for this CID or piece root. */
let envelope: Promise<boolean> | undefined

/** The piece service on a piece origin, or `undefined` on any other origin. */
const pieces = createPieceService(site, (loaded) => {
  envelope = undefined
  // The piece is the only source of blocks: no router and no provider is asked.
  gateway = new Gateway(
    new Network({ routers: [], store: loaded.blocks, fallbacks: [] })
  )
})

/**
 * The content this origin serves now. A CID origin never changes. A piece
 * origin serves its checked CAR's root. A DNSLink origin delegates to
 * {@link resolveSiteLink}.
 *
 * @throws {RetrievalError} When the origin serves no content or the name resolves to nothing.
 */
async function currentRoot(event: FetchEvent): Promise<Root> {
  if (site == null)
    throw new RetrievalError('not-found', 'This host serves no content')
  if (site.kind === 'cid') return { cid: site.cid, base: [] }
  if (site.kind === 'piece') {
    if (pieces == null)
      throw new RetrievalError('not-found', 'This host serves no piece')
    const { root } = await pieces.verifiedPiece(
      event,
      new URL(event.request.url)
    )
    if (root == null)
      throw new RetrievalError('not-found', 'This piece is one file')
    return { cid: root, base: [] }
  }
  return await resolveSiteLink(site.domain, store, event)
}

/**
 * Whether this CID origin's root is a folder that holds an encrypted
 * envelope. The root never changes, so the answer is found once for each
 * worker. A lookup that fails counts as yes for that request and is asked
 * again by the next one.
 */
function holdsEnvelope(cid: Cid): Promise<boolean> {
  if (site == null || site.kind === 'dnslink') return Promise.resolve(false)
  // The root's own block says whether the name is there, and the navigation reads that block
  // anyway. Only a root that lists the name costs the look at the file.
  envelope ??= gateway
    .has(cid, ENVELOPE_NAME)
    .then(
      async (listed) =>
        listed && (await gateway.stat(cid, [ENVELOPE_NAME])).encrypted === true
    )
    .catch(() => {
      envelope = undefined
      return true
    })
  return envelope
}

/** `GET /_fp/api/stat`. */
async function stat(event: FetchEvent, url: URL): Promise<Response> {
  const { signal } = event.request
  /** Set when a guessed name is missing, which is an answer and not a failure. */
  let missed = false
  /** The site's root and the path under it, once they are known. A `_redirects` rule needs both. */
  let found: { root: Root; own: string[] } | undefined
  try {
    const own = pathSegments(url.searchParams.get('path') ?? '/')
    if (pieces != null) {
      const file = await pieces.verifiedPiece(event, url)
      if (file.kind === 'file')
        return json({ stat: pieceFileStat(file, own) } satisfies StatReply)
    }
    const root = await currentRoot(event)
    const { cid, base } = root
    const segments = [...base, ...own]
    // `guess` says that the name may well be missing, as the envelope of a root is. The root's
    // own block then answers "not there", and no provider is asked for a file it does not have.
    const [name] = own
    if (
      url.searchParams.has('guess') &&
      base.length === 0 &&
      own.length === 1 &&
      name != null &&
      !(await gateway.has(cid, name, signal))
    ) {
      missed = true
      throw new RetrievalError('not-found', 'Nothing at this path')
    }
    found = { root, own }
    return json({
      stat: await gateway.stat(cid, segments, signal),
    } satisfies StatReply)
  } catch (error) {
    let failed = error
    if (found != null && namesNothing(error)) {
      try {
        const answer = await statByRule(
          gateway,
          site,
          found.root,
          found.own,
          url,
          signal
        )
        if (answer != null) return json(answer)
      } catch (ruleError) {
        failed = ruleError
      }
    }
    // A 404 would put an error in the console of every folder that is not a share.
    return json(
      { error: apiError(failed) } satisfies StatReply,
      missed ? 200 : statusOf(failed)
    )
  }
}

/**
 * `GET /_fp/api/providers`: where this origin's content comes from. A piece
 * has the one provider its checked copy came from, and says whether the
 * routers list its CAR's root. A root has the providers the routers list, the
 * one that answers first ahead of the others.
 */
async function providers(event: FetchEvent, url: URL): Promise<Response> {
  try {
    if (pieces != null) {
      const file = await pieces.verifiedPiece(event, url)
      return json({
        providers: [{ origin: file.provider }],
        ...(file.root != null &&
          url.searchParams.has(PROVIDERS_ROOT_PARAM) &&
          (await pieces.rootListed(file.root)) && {
            rootListed: true as const,
          }),
      } satisfies ProvidersReply)
    }
    const { cid } = await currentRoot(event)
    const listed = gateway.network.providers(cid)
    const items: ProvidersReply['providers'] = listed.origins.map((origin) => ({
      origin,
    }))
    if (listed.done) {
      for (const origin of gateway.network.fallbacks) {
        if (!listed.origins.includes(origin))
          items.push({ origin, fallback: true })
      }
    }
    return json({ providers: items } satisfies ProvidersReply)
  } catch {
    // The list is secondary information: a page shows none when it is not known.
    return json({ providers: [] } satisfies ProvidersReply)
  }
}

/** `GET /_fp/api/tree`: one JSON line per directory, as each is listed. */
function tree(event: FetchEvent, url: URL): Response {
  const { signal } = event.request
  const encoder = new TextEncoder()
  const line = (value: TreeLine): Uint8Array =>
    encoder.encode(`${JSON.stringify(value)}\n`)
  let batches: ReturnType<Gateway['tree']> | undefined
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          if (batches == null) {
            const { cid, base } = await currentRoot(event)
            const segments = [
              ...base,
              ...pathSegments(url.searchParams.get('path') ?? '/'),
            ]
            batches = gateway.tree(cid, segments, signal)
          }
          const { done, value } = await batches.next()
          if (done === true) {
            controller.enqueue(line({ done: true, truncated: value }))
            controller.close()
            return
          }
          controller.enqueue(line({ entries: value }))
        } catch (error) {
          controller.enqueue(line({ error: apiError(error) }))
          controller.close()
        }
      },
      async cancel() {
        await batches?.return(false).catch(() => undefined)
      },
    }),
    {
      headers: {
        'content-type': 'application/x-ndjson',
        'cache-control': 'no-store',
      },
    }
  )
}

/**
 * A request for stored content. A top-level navigation gets the bytes only
 * when they are HTML: a file a viewer opens, a directory without
 * `index.html`, and any failure get the shell, which shows the viewer, the
 * tree, or the error.
 */
async function content(event: FetchEvent, url: URL): Promise<Response> {
  const { request } = event
  const page = request.mode === 'navigate' && request.destination === 'document'
  const wantsBytes = asksDownload(url)
  /** The site's root and the path under it, once they are known. A `_redirects` rule needs both. */
  let found: { root: Root; own: string[] } | undefined
  try {
    const own = pathSegments(url.pathname)
    if (pieces != null) {
      // A page's first request does not wait for the download: the shell shows how far it is.
      if (page && pieces.loader.verified == null) return await shell(event)
      const file = await pieces.verifiedPiece(event, url)
      if (file.kind === 'file') {
        const info = pieceFileStat(file, own)
        if (page && !wantsBytes && viewerKind(info.type ?? '') !== 'html')
          return await shell(event)
        return fileResponse(openPiece(file, info, request), request, url, site)
      }
    }
    const root = await currentRoot(event)
    const { cid, base } = root
    found = { root, own }
    const segments = [...base, ...own]
    // An old share link names the root with the key in the fragment, which never reaches the
    // worker. An `index.html` beside the envelope would get that fragment, so such a root opens in the shell.
    if (page && !wantsBytes && own.length === 0 && (await holdsEnvelope(cid)))
      return await shell(event)
    // A name that says video, PDF, or image opens in a viewer. The shell asks for what it
    // needs, so no request for the file's bytes is opened here and then thrown away.
    // A path that ends with a slash names a folder, whatever it is called: `three.js/` is one.
    // A site with a `_redirects` file is the exception: a missing path may get a web page, a
    // redirect, or a status of its own. There the metadata says whether the path is there,
    // without its bytes, and a miss goes to the rules.
    const named = url.pathname.endsWith('/')
      ? undefined
      : typeFromName(own.at(-1) ?? '')
    if (page && !wantsBytes && named != null && viewerKind(named) !== 'html') {
      if (!(await hasRulesFile(gateway, root))) return await shell(event)
      const info = await gateway.stat(cid, segments, request.signal)
      if (info.kind === 'file') return await shell(event)
    }
    if (request.method === 'HEAD') {
      // The metadata answers a HEAD. Opening the file would start a CAR of all its bytes.
      const info = await statFile(gateway, cid, segments, true, request.signal)
      if (info == null) return new Response(null, { status: 404 })
      return fileResponse(
        { stat: info, start: 0, end: info.size, partial: false, body: null },
        request,
        url,
        site
      )
    }
    const opened = await openRanged(gateway, cid, segments, request)
    if (!('body' in opened)) {
      if (page) return await shell(event)
      return new Response('This path is a directory', { status: 404 })
    }
    if (page && !wantsBytes && viewerKind(opened.stat.type ?? '') !== 'html') {
      void opened.body.cancel()
      return await shell(event)
    }
    // A directory URL without a trailing slash would resolve the page's relative links one level up.
    if (
      request.mode === 'navigate' &&
      opened.directory === true &&
      !url.pathname.endsWith('/')
    ) {
      void opened.body.cancel()
      return Response.redirect(
        `${url.origin}${url.pathname}/${url.search}`,
        301
      )
    }
    return fileResponse(opened, request, url, site)
  } catch (error) {
    if (request.signal.aborted) return new Response(null, { status: 499 })
    let failed = error
    if (found != null && namesNothing(error)) {
      try {
        const answer = await contentByRule(
          gateway,
          site,
          event,
          url,
          found.root,
          found.own
        )
        if (answer != null) return answer
      } catch (ruleError) {
        if (request.signal.aborted) return new Response(null, { status: 499 })
        failed = ruleError
      }
    }
    if (page) {
      const shown = await shell(event)
      // The spec answers a broken `_redirects` file with a 500. The shell shows why.
      if (failed instanceof RetrievalError && failed.code === 'bad-redirects')
        return new Response(shown.body, {
          status: STATUS['bad-redirects'],
          headers: shown.headers,
        })
      return shown
    }
    return failure(failed)
  }
}

/** Route one request of a content origin. */
async function route(event: FetchEvent, url: URL): Promise<Response> {
  const { request } = event
  const path = url.pathname
  if (path.startsWith(ENCRYPTED_PREFIX)) {
    let inside: string[]
    try {
      inside = pathSegments(path.slice(ENCRYPTED_PREFIX.length))
    } catch {
      inside = []
    }
    const [session, ...rest] = inside
    if (session == null) return new Response('Not found', { status: 404 })
    return await relay(session, rest, request)
  }
  // A page inside a decrypted site asks for `/style.css`: it means the site's root, not the origin's.
  const client =
    event.clientId === '' ? undefined : await self.clients.get(event.clientId)
  const frame = encryptedBase(client?.url) ?? encryptedBase(request.referrer)
  if (frame != null && request.destination !== 'document') {
    const inner = [frame.session, ...frame.base, ...pathSegments(path)]
    // A link such as `/about/` would move the frame out of the share's prefix, and the next
    // page's own requests could no longer be told from the origin's. The frame is sent back under it.
    if (request.mode === 'navigate')
      return Response.redirect(
        `${url.origin}${ENCRYPTED_PREFIX}${inner.map(encodeURIComponent).join('/')}${path.endsWith('/') ? '/' : ''}${url.search}`,
        302
      )
    return await relay(frame.session, inner.slice(1), request)
  }
  return await content(event, url)
}

self.addEventListener('install', (event) => {
  // The shell is fetched now, so the first navigation the worker handles needs no network for it.
  event.waitUntil(
    Promise.all([
      self.skipWaiting(),
      loadShell('no-cache').catch(() => undefined),
    ])
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys()
      await Promise.all(
        names
          // This also drops `fp-app-v1`, where the shell was kept until 2026-12-04.
          .filter(
            (name) =>
              name.startsWith('fp-') &&
              name !== DATA_CACHE &&
              name !== PIECE_CACHE
          )
          .map((name) => caches.delete(name))
      )
      await self.clients.claim()
    })()
  )
})

self.addEventListener('message', (event) => {
  const message = event.data as ProvidersMessage | undefined
  if (message?.type !== 'fp-providers') return
  try {
    const cid = parseCid(message.cid)
    // Only this origin's own root is seeded. Page script could otherwise fill the provider
    // lists, in memory and in the store, with a list for every CID it names.
    if (site == null || site.kind === 'piece') return
    const own = site.kind === 'cid' ? site.cid : currentLinkCid()
    if (own == null || !equalCidBytes(own, cid)) return
    gateway.network.seed(cid, message.origins, message.complete === true)
  } catch {
    // A message that names no CID seeds nothing.
  }
})

self.addEventListener('fetch', (event) => {
  const { request } = event
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (request.method !== 'GET' && request.method !== 'HEAD') return
  const path = url.pathname
  const navigation = request.mode === 'navigate'
  // In development Vite serves the app's own modules from these paths.
  if (import.meta.env.DEV && /^\/(@|src\/|node_modules\/|__)/.test(path)) return
  // Hashed assets come from the server and then from the HTTP cache, which page script cannot write.
  if (path.startsWith(ASSETS_PREFIX)) return
  let first: string | undefined
  try {
    first = pathSegments(path)[0]
  } catch {
    // A path whose `..` climbs above the root names nothing.
    event.respondWith(new Response('Bad path', { status: 400 }))
    return
  }
  if (site == null) {
    // The apex has no content: it serves the shell, which shows the home page.
    // /ipfs/, /ipns/, and /piece/ paths are the Worker's redirects, so they go to the network.
    if (navigation && first !== '_fp' && !/^\/(ip[fn]s|piece)\//.test(path))
      event.respondWith(shell(event))
    return
  }
  // Another spelling of a reserved path, such as `/%5Ffp/` or `//_fp/`, is not content and not a route.
  if (!path.startsWith('/_fp/') && first === '_fp') {
    event.respondWith(new Response('Not found', { status: 404 }))
    return
  }
  // A share link opens in the shell, whatever the root holds.
  if (path === SHARE_PATH) {
    if (navigation) event.respondWith(shell(event))
    return
  }
  if (path === PIECE_PATH)
    event.respondWith(
      pieces == null
        ? new Response('Not found', { status: 404 })
        : pieces.pieceStatus(event, url)
    )
  else if (path === PIECE_RAW_PATH && pieces != null)
    event.respondWith(pieces.pieceDownload(event, url))
  else if (path === STAT_PATH) event.respondWith(stat(event, url))
  else if (path === PROVIDERS_PATH) event.respondWith(providers(event, url))
  else if (path === TREE_PATH) event.respondWith(tree(event, url))
  else if (path === BROWSE_PREFIX || path.startsWith(`${BROWSE_PREFIX}/`)) {
    // The viewer's page is bound to a root like any other, so its requests all read one release.
    if (navigation)
      event.respondWith(
        currentRoot(event).then(
          () => shell(event),
          () => shell(event)
        )
      )
  } else if (path.startsWith('/_fp/') && !path.startsWith(ENCRYPTED_PREFIX))
    return
  else event.respondWith(route(event, url))
})
