/**
 * The service worker: a verifying IPFS gateway for one origin.
 *
 * On `{cid}.filecoin.page`, and on the host of a DNSLink name, it answers
 * every request under the root CID from storage providers, checking each block against its CID. A navigation gets
 * the stored bytes when they are a web page, and the app shell when a viewer
 * should open instead. Decrypted files are relayed from the page that holds
 * the key, so no key ever reaches the worker.
 *
 * @see https://developer.mozilla.org/en-US/docs/Web/API/Service_Worker_API
 * @module
 */

import { CID } from 'multiformats/cid'
import { type DnsLink, resolveDnsLink } from '../ipfs/dnslink.ts'
import { RetrievalError, STATUS } from '../ipfs/errors.ts'
import { Gateway, MAX_TREE_ENTRIES, type OpenFile } from '../ipfs/gateway.ts'
import { type ByteStore, Network } from '../ipfs/network.ts'
import { parseSiteHost, pathSegments } from '../shared/address.ts'
import {
  ALLOW_HTTP,
  DNS_RESOLVERS,
  FALLBACK_GATEWAYS,
  ROUTERS,
} from '../shared/config.ts'
import { contentTypeHeader, viewerKind } from '../shared/media.ts'
import {
  type ApiError,
  ASSETS_PREFIX,
  BROWSE_PREFIX,
  ENCRYPTED_PREFIX,
  type ProvidersMessage,
  type ReadChunk,
  type ReadHead,
  type ReadRequest,
  STAT_PATH,
  type StatReply,
  TREE_PATH,
  type TreeLine,
} from '../shared/protocol.ts'
import { parseRange } from '../shared/range.ts'

declare const self: ServiceWorkerGlobalScope

/** The cache of the shell and the hashed assets. A new name drops the old cache on activation. */
const APP_CACHE = 'fp-app-v1'
/** The cache of verified blocks and provider lists. */
const DATA_CACHE = 'fp-data-v1'
/** Milliseconds between two checks for a new shell. */
const SHELL_REFRESH_MS = 60_000
/** Milliseconds a page may take to start answering a read of a decrypted file. */
const READ_TIMEOUT_MS = 15_000

/** Milliseconds a navigation waits for a fresh DNSLink answer before it uses the last one. */
const LINK_WAIT_MS = 1500

/** What this origin serves, or `undefined` on the apex. */
const site = parseSiteHost(self.location.host)

/** The content of this origin: a root CID, and the path under it that is the site's root. */
interface Root {
  cid: CID
  base: readonly string[]
}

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
}

const gateway = new Gateway(
  new Network({
    routers: ROUTERS,
    store,
    allowHttp: ALLOW_HTTP,
    fallbacks: FALLBACK_GATEWAYS,
  })
)

/** The last DNSLink answer of this origin's name, and when it arrived. */
let link: { root: Root; ttl: number; at: number } | undefined
let linkRefresh: Promise<Root> | undefined

/** Ask DNS what the name points at now, and keep the answer for the next start of the worker. */
function refreshLink(domain: string): Promise<Root> {
  linkRefresh ??= resolveDnsLink(domain, { resolvers: DNS_RESOLVERS })
    .then((answer) => keepLink(domain, answer))
    .finally(() => {
      linkRefresh = undefined
    })
  return linkRefresh
}

/** Keep a DNSLink answer in memory and in the store. */
function keepLink(
  domain: string,
  answer: Pick<DnsLink, 'cid' | 'path' | 'ttl'>
): Root {
  link = {
    root: { cid: answer.cid, base: answer.path },
    ttl: answer.ttl,
    at: Date.now(),
  }
  const saved = {
    cid: answer.cid.toString(),
    path: answer.path,
    ttl: answer.ttl,
    at: link.at,
  }
  void store.set(
    `dnslink/${domain}`,
    new TextEncoder().encode(JSON.stringify(saved))
  )
  return link.root
}

/**
 * The content this origin serves now. A CID origin never changes. A DNSLink
 * name is asked again only on a navigation, so every request of one page
 * load reads the same version. A navigation waits a moment for a fresh
 * answer and then uses the last one, which also keeps a visited site
 * working offline.
 *
 * @param navigation - Whether the request loads a page.
 * @throws {RetrievalError} When the name resolves to nothing and no earlier answer is kept.
 */
async function currentRoot(navigation: boolean): Promise<Root> {
  if (site == null)
    throw new RetrievalError('not-found', 'This host serves no content')
  if (site.kind === 'cid') return { cid: site.cid, base: [] }
  if (link == null) {
    const saved = await store
      .get(`dnslink/${site.domain}`)
      .catch(() => undefined)
    if (saved != null && link == null) {
      try {
        const { cid, path, ttl, at } = JSON.parse(
          new TextDecoder().decode(saved)
        ) as {
          cid: string
          path: string[]
          ttl: number
          at: number
        }
        link = { root: { cid: CID.parse(cid), base: path }, ttl, at }
      } catch {
        // A record this version cannot read is asked again.
      }
    }
  }
  if (link == null) return await refreshLink(site.domain)
  if (!navigation || Date.now() - link.at < link.ttl * 1000) return link.root
  const last = link.root
  const fresh = refreshLink(site.domain).catch(() => last)
  const wait = new Promise<Root>((resolve) =>
    setTimeout(() => resolve(last), LINK_WAIT_MS)
  )
  return await Promise.race([fresh, wait])
}

self.addEventListener('install', (event) => {
  // The shell is fetched now, so the first navigation the worker handles needs no network for it.
  event.waitUntil(
    Promise.all([self.skipWaiting(), refreshShell().catch(() => undefined)])
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys()
      await Promise.all(
        names
          .filter(
            (name) =>
              name.startsWith('fp-') &&
              name !== APP_CACHE &&
              name !== DATA_CACHE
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
    const cid = CID.parse(message.cid)
    gateway.network.seed(cid, message.origins)
    if (site?.kind === 'dnslink' && message.link != null && link == null)
      keepLink(site.domain, { cid, ...message.link })
  } catch {
    // A message that names no CID seeds nothing.
  }
})

let shellCheckedAt = 0

/** Fetch the shell from the server and keep it. Any path outside `/_fp/` returns it. */
async function refreshShell(): Promise<Response | undefined> {
  shellCheckedAt = Date.now()
  const response = await fetch('/', { cache: 'no-cache' })
  const type = response.headers.get('content-type') ?? ''
  if (!response.ok || !type.includes('text/html')) return undefined
  const cache = await caches.open(APP_CACHE)
  await cache.put('/_fp/shell', response.clone())
  return response
}

/** The app shell: from the cache at once, checked against the server at most once a minute. */
async function shell(event: FetchEvent): Promise<Response> {
  const cache = await caches.open(APP_CACHE)
  const cached = await cache.match('/_fp/shell')
  if (cached != null) {
    if (Date.now() - shellCheckedAt > SHELL_REFRESH_MS)
      event.waitUntil(refreshShell().catch(() => undefined))
    return cached
  }
  return (
    (await refreshShell()) ??
    new Response('filecoin.page is offline', { status: 503 })
  )
}

/** A hashed asset: from the cache, else from the server and then kept. */
async function asset(request: Request): Promise<Response> {
  const cache = await caches.open(APP_CACHE)
  const cached = await cache.match(request.url)
  if (cached != null) return cached
  const response = await fetch(request.url)
  // An HTML answer to an asset URL is a server's fallback page, never the asset.
  if (
    response.ok &&
    !(response.headers.get('content-type') ?? '').includes('text/html')
  )
    await cache.put(request.url, response.clone())
  return response
}

/** The code and message of any error, in the shape the page reads. */
function apiError(error: unknown): ApiError {
  if (error instanceof RetrievalError)
    return { code: error.code, message: error.message }
  return { code: 'failed', message: 'The request failed' }
}

const statusOf = (error: unknown): number =>
  error instanceof RetrievalError ? STATUS[error.code] : 500

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    },
  })

/** `GET /_fp/api/stat`. */
async function stat(url: URL, signal: AbortSignal): Promise<Response> {
  try {
    const { cid, base } = await currentRoot(false)
    const segments = [
      ...base,
      ...pathSegments(url.searchParams.get('path') ?? '/'),
    ]
    return json({
      stat: await gateway.stat(cid, segments, signal),
    } satisfies StatReply)
  } catch (error) {
    return json({ error: apiError(error) } satisfies StatReply, statusOf(error))
  }
}

/** `GET /_fp/api/tree`: one JSON line per directory, as each is listed. */
function tree(url: URL, signal: AbortSignal): Response {
  const encoder = new TextEncoder()
  const line = (value: TreeLine): Uint8Array =>
    encoder.encode(`${JSON.stringify(value)}\n`)
  let batches: ReturnType<Gateway['tree']> | undefined
  let count = 0
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          if (batches == null) {
            const { cid, base } = await currentRoot(false)
            const segments = [
              ...base,
              ...pathSegments(url.searchParams.get('path') ?? '/'),
            ]
            batches = gateway.tree(cid, segments, signal)
          }
          const { done, value } = await batches.next()
          if (done === true) {
            controller.enqueue(
              line({ done: true, truncated: count >= MAX_TREE_ENTRIES })
            )
            controller.close()
            return
          }
          count += value.length
          controller.enqueue(line({ entries: value }))
        } catch (error) {
          controller.enqueue(line({ error: apiError(error) }))
          controller.close()
        }
      },
      async cancel() {
        await batches?.return().catch(() => undefined)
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

/** The response of an opened file: 200, or 206 for a range. */
function fileResponse(file: OpenFile, request: Request, url: URL): Response {
  const { stat: info, start, end } = file
  const partial =
    parseRange(request.headers.get('range')) != null && info.size > 0
  const headers = new Headers({
    'content-type': contentTypeHeader(info.type ?? 'application/octet-stream'),
    'content-length': String(end - start),
    'accept-ranges': 'bytes',
    // The bytes under a CID never change. A DNSLink name can point at new content at any time.
    'cache-control':
      site?.kind === 'dnslink'
        ? 'no-cache'
        : 'public, max-age=29030400, immutable',
    etag: `"${info.cid}"`,
    'x-ipfs-path': `${site?.kind === 'dnslink' ? `/ipns/${site.domain}` : `/ipfs/${site?.cid}`}${url.pathname === '/' ? '' : url.pathname}`,
  })
  if (partial)
    headers.set('content-range', `bytes ${start}-${end - 1}/${info.size}`)
  const filename = url.searchParams.get('filename')
  if (url.searchParams.get('download') === 'true' || filename != null) {
    const name = filename ?? pathSegments(url.pathname).at(-1) ?? info.cid
    headers.set(
      'content-disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(name)}`
    )
  }
  if (request.method === 'HEAD') {
    void file.body.cancel()
    return new Response(null, { status: partial ? 206 : 200, headers })
  }
  return new Response(file.body, { status: partial ? 206 : 200, headers })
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
  try {
    const { cid, base } = await currentRoot(request.mode === 'navigate')
    const segments = [...base, ...pathSegments(url.pathname)]
    const opened = await gateway.open(cid, segments, {
      range: parseRange(request.headers.get('range')),
      index: true,
      signal: request.signal,
    })
    if (!('body' in opened)) {
      if (page) return await shell(event)
      return new Response('This path is a directory', { status: 404 })
    }
    const wantsBytes =
      url.searchParams.has('download') || url.searchParams.has('filename')
    if (page && !wantsBytes && viewerKind(opened.stat.type ?? '') !== 'html') {
      void opened.body.cancel()
      return await shell(event)
    }
    // A directory URL without a trailing slash would resolve the page's relative links one level up.
    if (request.mode === 'navigate' && !url.pathname.endsWith('/')) {
      const named = pathSegments(url.pathname).at(-1)
      const viaIndex =
        named !== 'index.html' &&
        (await gateway.stat(cid, segments, request.signal)).kind === 'directory'
      if (viaIndex) {
        void opened.body.cancel()
        return Response.redirect(
          `${url.origin}${url.pathname}/${url.search}`,
          301
        )
      }
    }
    return fileResponse(opened, request, url)
  } catch (error) {
    if (request.signal.aborted) return new Response(null, { status: 499 })
    if (page) return await shell(event)
    return new Response(apiError(error).message, { status: statusOf(error) })
  }
}

/** The session and the site root of a URL under {@link ENCRYPTED_PREFIX}, such as a frame's own URL. */
function encryptedBase(
  href: string | undefined
): { session: string; base: string[] } | undefined {
  if (href == null || href === '') return undefined
  const url = new URL(href)
  if (
    url.origin !== self.location.origin ||
    !url.pathname.startsWith(ENCRYPTED_PREFIX)
  )
    return undefined
  const [session, first] = pathSegments(
    url.pathname.slice(ENCRYPTED_PREFIX.length)
  )
  return session == null
    ? undefined
    : { session, base: first == null ? [] : [first] }
}

/**
 * Serve a decrypted file. The worker asks every open page for it, and the
 * page that holds the session answers with a head and then chunks, one per
 * pull, so a slow reader slows the decryption instead of filling memory.
 */
async function relay(
  session: string,
  path: string[],
  request: Request
): Promise<Response> {
  const pages = (await self.clients.matchAll({ type: 'window' })).filter(
    (page) => !new URL(page.url).pathname.startsWith(ENCRYPTED_PREFIX)
  )
  const locked: ReadHead = {
    ok: false,
    status: 504,
    message: 'This share is locked. Open its link again.',
  }
  // Every page is asked on its own port. The page that holds the session answers `ok`, and the others answer 404.
  const answer = await new Promise<{ head: ReadHead; port?: MessagePort }>(
    (resolve) => {
      let waiting = pages.length
      if (waiting === 0) resolve({ head: locked })
      const timer = setTimeout(() => resolve({ head: locked }), READ_TIMEOUT_MS)
      for (const page of pages) {
        const { port1, port2 } = new MessageChannel()
        port1.onmessage = (event: MessageEvent<ReadHead>) => {
          if (event.data.ok) {
            clearTimeout(timer)
            resolve({ head: event.data, port: port1 })
            return
          }
          port1.close()
          if (--waiting === 0) {
            clearTimeout(timer)
            resolve({ head: event.data })
          }
        }
        const message: ReadRequest = {
          type: 'fp-read',
          session,
          path,
          range: request.headers.get('range'),
          port: port2,
        }
        page.postMessage(message, [port2])
      }
    }
  )
  const first = answer.head
  const port1 = answer.port
  if (!first.ok || port1 == null)
    return new Response(first.ok ? '' : first.message, {
      status: first.ok ? 500 : first.status,
    })
  const partial = request.headers.has('range')
  const headers = new Headers({
    'content-type': contentTypeHeader(first.type),
    'content-length': String(first.end - first.start),
    'accept-ranges': 'bytes',
    // Decrypted bytes stay out of every cache.
    'cache-control': 'no-store',
  })
  // A decrypted page loads nothing from another site: a request would tell that site who opened the share.
  if (viewerKind(first.type) === 'html')
    headers.set(
      'content-security-policy',
      "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; form-action 'none'"
    )
  if (partial)
    headers.set(
      'content-range',
      `bytes ${first.start}-${first.end - 1}/${first.size}`
    )
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        return new Promise<void>((resolve) => {
          port1.onmessage = (event: MessageEvent<ReadChunk>) => {
            const chunk = event.data
            if ('bytes' in chunk) controller.enqueue(chunk.bytes)
            else {
              if ('error' in chunk) controller.error(new Error(chunk.error))
              else controller.close()
              port1.close()
            }
            resolve()
          }
          port1.postMessage('pull')
        })
      },
      cancel() {
        port1.postMessage('cancel')
        port1.close()
      },
    },
    { highWaterMark: 0 }
  )
  return new Response(request.method === 'HEAD' ? null : body, {
    status: partial ? 206 : 200,
    headers,
  })
}

/** Route one request of a content origin. */
async function route(event: FetchEvent, url: URL): Promise<Response> {
  const { request } = event
  const path = url.pathname
  if (path.startsWith(ENCRYPTED_PREFIX)) {
    const [session, ...rest] = pathSegments(path.slice(ENCRYPTED_PREFIX.length))
    if (session == null) return new Response('Not found', { status: 404 })
    return await relay(session, rest, request)
  }
  // A page inside a decrypted site asks for `/style.css`: it means the site's root, not the origin's.
  const client =
    event.clientId === '' ? undefined : await self.clients.get(event.clientId)
  const frame = encryptedBase(client?.url) ?? encryptedBase(request.referrer)
  if (frame != null && request.destination !== 'document')
    return await relay(
      frame.session,
      [...frame.base, ...pathSegments(path)],
      request
    )
  return await content(event, url)
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (request.method !== 'GET' && request.method !== 'HEAD') return
  const path = url.pathname
  const navigation = request.mode === 'navigate'
  // In development Vite serves the app's own modules from these paths.
  if (import.meta.env.DEV && /^\/(@|src\/|node_modules\/|__)/.test(path)) return
  if (path.startsWith(ASSETS_PREFIX)) {
    event.respondWith(asset(request))
    return
  }
  if (site == null) {
    // The apex has no content: it serves the shell, which shows the home page.
    // /ipfs/ and /ipns/ paths are the Worker's redirects, so they go to the network.
    if (navigation && !path.startsWith('/_fp/') && !/^\/ip[fn]s\//.test(path))
      event.respondWith(shell(event))
    return
  }
  if (path === STAT_PATH) event.respondWith(stat(url, request.signal))
  else if (path === TREE_PATH) event.respondWith(tree(url, request.signal))
  else if (path === BROWSE_PREFIX || path.startsWith(`${BROWSE_PREFIX}/`)) {
    if (navigation) event.respondWith(shell(event))
  } else if (path.startsWith('/_fp/') && !path.startsWith(ENCRYPTED_PREFIX))
    return
  else event.respondWith(route(event, url))
})
