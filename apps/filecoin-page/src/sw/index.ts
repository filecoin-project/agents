/**
 * The service worker: a verifying IPFS gateway for one origin.
 *
 * On `{cid}.filecoin.page`, and on the host of a DNSLink name, it answers
 * every request under the root CID from storage providers, checking each block against its CID. A navigation gets
 * the stored bytes when they are a web page, and the app shell when a viewer
 * should open instead. Decrypted files are relayed from the page that holds
 * the key, so no key ever reaches the worker.
 *
 * On a piece's origin it downloads the whole piece, checks it against its
 * PieceCID, and then serves it from the checked copy: a CAR through the same
 * gateway, with the piece as its only source of blocks, and anything else
 * as one file.
 *
 * @see https://developer.mozilla.org/en-US/docs/Web/API/Service_Worker_API
 * @module
 */

import { CID } from 'multiformats/cid'
import { clampTtl, type DnsLink, resolveDnsLink } from '../ipfs/dnslink.ts'
import { RetrievalError, STATUS } from '../ipfs/errors.ts'
import { Gateway, type OpenFile } from '../ipfs/gateway.ts'
import { type ByteStore, Network } from '../ipfs/network.ts'
import { findProviders } from '../ipfs/routing.ts'
import { parseNetwork, providerBase } from '../piece/lookup.ts'
import {
  type LoadRequest,
  PieceLoader,
  type PieceStore,
  type VerifiedPiece,
} from '../piece/piece.ts'
import {
  asksDownload,
  cidLabel,
  PathError,
  parseSiteHost,
  pathSegments,
} from '../shared/address.ts'
import {
  ALLOW_HTTP,
  DNS_RESOLVERS,
  FALLBACK_GATEWAYS,
  FILECOIN_API,
  MAX_PIECE_BYTES,
  ROUTERS,
} from '../shared/config.ts'
import { contentTypeHeader, typeFromName, viewerKind } from '../shared/media.ts'
import { PROVIDER_ID, parsePiece } from '../shared/piece.ts'
import {
  type ApiError,
  ASSETS_PREFIX,
  BROWSE_PREFIX,
  ENCRYPTED_PREFIX,
  ENVELOPE_NAME,
  PIECE_PATH,
  PIECE_RAW_PATH,
  type PieceReply,
  PROVIDERS_PATH,
  PROVIDERS_ROOT_PARAM,
  type ProvidersMessage,
  type ProvidersReply,
  type ReadChunk,
  type ReadHead,
  type ReadRequest,
  type SessionsRequest,
  SHARE_PATH,
  STAT_PATH,
  type Stat,
  type StatReply,
  TREE_PATH,
  type TreeLine,
} from '../shared/protocol.ts'
import { parseRange, resolveRange } from '../shared/range.ts'
import {
  MAX_REDIRECTS_BYTES,
  matchRedirects,
  parseRedirects,
  REDIRECTS_FILE,
  type RedirectMatch,
  type RedirectRule,
  RedirectsError,
} from '../shared/redirects.ts'

declare const self: ServiceWorkerGlobalScope

/**
 * The cache of blocks and provider lists. Page script on a content origin
 * can write it, so nothing read from it is trusted: a block is hashed again,
 * and a DNSLink record is only a hint that DNS has to confirm before a
 * navigation uses it. The shell and its assets are
 * not kept here for the same reason. They come from the browser's HTTP
 * cache, which no page can write.
 */
const DATA_CACHE = 'fp-data-v1'
/**
 * The cache of a piece's chunks. Page script can write it too. A copy found
 * here is hashed again before it is used, and every chunk is checked against
 * a SHA-256 in the worker's memory each time it is read.
 */
const PIECE_CACHE = 'fp-piece-v1'
/** Pages whose root is remembered before the pages that have closed are dropped from the map. */
const MAX_BOUND_CLIENTS = 64
/** Milliseconds between two checks for a new shell. */
const SHELL_REFRESH_MS = 60_000
/** Milliseconds a page may take to start answering a read of a decrypted file. */
const READ_TIMEOUT_MS = 15_000
/** Milliseconds the open pages get to say which share sessions they hold. */
const SESSIONS_TIMEOUT_MS = 1_000
/** Milliseconds between two checks that the page that decrypts a file is still open. */
const PAGE_CHECK_MS = 5000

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

/** A piece's chunks in the Cache API, one entry for each. */
const pieceStore: PieceStore = {
  async get(key) {
    const cache = await caches.open(PIECE_CACHE)
    const response = await cache.match(`/_fp/piece-data/${key}`)
    return response == null
      ? undefined
      : new Uint8Array(await response.arrayBuffer())
  },
  async set(key, bytes) {
    const cache = await caches.open(PIECE_CACHE)
    await cache.put(`/_fp/piece-data/${key}`, new Response(bytes as BodyInit))
  },
  async clear(prefix) {
    if (prefix === '') {
      await caches.delete(PIECE_CACHE)
      return
    }
    const cache = await caches.open(PIECE_CACHE)
    const start = `/_fp/piece-data/${prefix}`
    for (const request of await cache.keys())
      if (new URL(request.url).pathname.startsWith(start))
        await cache.delete(request)
  },
}

/** What this origin's PieceCID says about its piece, or `undefined` on any other origin. */
const piece = site?.kind === 'piece' ? parsePiece(site.piece) : undefined

/** The loader of this origin's piece, or `undefined` on any other origin. */
const loader =
  piece == null
    ? undefined
    : new PieceLoader(piece, {
        store: pieceStore,
        api: FILECOIN_API,
        routers: ROUTERS,
        allowHttp: ALLOW_HTTP,
        ...(MAX_PIECE_BYTES != null && { maxBytes: MAX_PIECE_BYTES }),
        async free() {
          const { quota, usage } = await navigator.storage.estimate()
          return quota == null ? undefined : quota - (usage ?? 0)
        },
      })

/** The piece that {@link gateway} reads now. */
let served: VerifiedPiece | undefined

/** Milliseconds the routers get to say whether a CAR's root is listed. */
const ROOT_LISTED_MS = 5000

/** The answer of {@link rootListed} for the piece that is served: one that is on its way, or a yes. */
let rootAnswer: { root: CID; listed: Promise<boolean> } | undefined

/**
 * Whether a checked CAR's root also has an IPFS origin that can open it: a
 * router lists a gateway for it. The page then offers that origin.
 *
 * @param root - The root of a CAR whose piece was checked.
 */
function rootListed(root: CID): Promise<boolean> {
  if (rootAnswer?.root === root) return rootAnswer.listed
  const listed =
    cidLabel(root) == null
      ? Promise.resolve(false)
      : new Promise<boolean>((resolve) => {
          const found = new AbortController()
          void findProviders(root, {
            routers: ROUTERS,
            allowHttp: ALLOW_HTTP,
            signal: AbortSignal.any([
              AbortSignal.timeout(ROOT_LISTED_MS),
              found.signal,
            ]),
            onProvider() {
              resolve(true)
              found.abort()
            },
          }).then(
            () => resolve(false),
            () => resolve(false)
          )
        })
  const answer = { root, listed }
  rootAnswer = answer
  // Only a yes is kept: a router that was slow or down is asked again the next time.
  void listed.then((yes) => {
    if (!yes && rootAnswer === answer) rootAnswer = undefined
  })
  return listed
}

/**
 * What a request says about where the piece is: the `network` and
 * `provider` of its own URL, or of the page it came from.
 */
async function loadRequest(event: FetchEvent, url: URL): Promise<LoadRequest> {
  let params = url.searchParams
  if (
    event.request.mode !== 'navigate' &&
    !params.has('network') &&
    !params.has('provider')
  ) {
    const client =
      event.clientId === '' ? undefined : await self.clients.get(event.clientId)
    const from = client?.url ?? event.request.referrer
    if (from !== '') params = new URL(from).searchParams
  }
  const given = params.get('provider')
  return {
    network: parseNetwork(params.get('network')),
    hint: providerBase(given, ALLOW_HTTP),
    ...(given != null && PROVIDER_ID.test(given) && { providerId: given }),
  }
}

/**
 * The checked piece of this origin. It is loaded when no copy is in memory,
 * which is also the case after the worker restarts.
 *
 * @throws {RetrievalError} When the piece cannot be loaded.
 */
async function verifiedPiece(
  event: FetchEvent,
  url: URL
): Promise<VerifiedPiece> {
  if (loader == null)
    throw new RetrievalError('not-found', 'This host serves no piece')
  const loaded =
    loader.verified ?? (await loader.load(await loadRequest(event, url)))
  if (served !== loaded) {
    served = loaded
    envelope = undefined
    // The piece is the only source of blocks: no router and no provider is asked.
    gateway = new Gateway(
      new Network({ routers: [], store: loaded.blocks, fallbacks: [] })
    )
  }
  return loaded
}

/** `GET /_fp/api/piece`: how far the piece is. The first request starts the load. */
async function pieceStatus(event: FetchEvent, url: URL): Promise<Response> {
  if (loader == null) return new Response('Not found', { status: 404 })
  const { phase } = loader.status
  // A page that has just opened starts a failed load again. A load that the worker lost
  // when it restarted starts again with any request.
  if (phase === 'idle' || (phase === 'failed' && url.searchParams.has('start')))
    event.waitUntil(
      loader.load(await loadRequest(event, url)).catch(() => undefined)
    )
  return json({
    piece: loader.piece.cid.toString(),
    status: loader.status,
  } satisfies PieceReply)
}

/** The stat of a piece that is one file. Only the root names it. */
function pieceFileStat(file: VerifiedPiece, own: readonly string[]): Stat {
  if (own.length > 0)
    throw new RetrievalError('not-found', 'This piece is one file')
  return {
    cid: file.piece.cid.toString(),
    kind: 'file',
    size: file.piece.size,
    type: file.type,
    ...(file.encrypted && { encrypted: true }),
  }
}

/**
 * Open a range of the checked piece as a file. The range applies only while
 * `If-Range` names the PieceCID.
 *
 * @throws {RetrievalError} `bad-range` when no byte is in the range.
 */
function openPiece(
  file: VerifiedPiece,
  stat: Stat,
  request: Request
): OpenFile {
  const ifRange = request.headers.get('if-range')
  const range =
    request.method === 'HEAD' ||
    (ifRange != null && ifRange !== `"${stat.cid}"`)
      ? undefined
      : parseRange(request.headers.get('range'))
  const selected = resolveRange(range, stat.size)
  if (selected == null) {
    const error = new RetrievalError(
      'bad-range',
      'No byte of the file is in the range'
    )
    error.size = stat.size
    throw error
  }
  return { stat, ...selected, body: file.stream(selected.start, selected.end) }
}

/** `GET /_fp/piece`: the checked piece as a download, whatever it holds. */
async function pieceDownload(event: FetchEvent, url: URL): Promise<Response> {
  const { request } = event
  try {
    const file = await verifiedPiece(event, url)
    const stat: Stat = {
      cid: file.piece.cid.toString(),
      kind: 'file',
      size: file.piece.size,
      type:
        file.kind === 'car'
          ? 'application/vnd.ipld.car'
          : 'application/octet-stream',
    }
    const response = fileResponse(openPiece(file, stat, request), request, url)
    response.headers.set(
      'content-disposition',
      attachment(`${stat.cid}${file.kind === 'car' ? '.car' : ''}`)
    )
    return response
  } catch (error) {
    return failure(error)
  }
}

/**
 * What this origin's name points at, and when the answer arrived. `confirmed`
 * is set when a DNS resolver gave the answer to this worker. A record from
 * the store is a hint: page script can write it.
 */
let link:
  | { root: Root; ttl: number; at: number; confirmed: boolean }
  | undefined
let linkRefresh: Promise<Root> | undefined

/**
 * Ask DNS what the name points at now, and keep the answer for the next
 * start of the worker. When DNS answers that the name has no record this
 * gateway can follow, the last root is forgotten, in memory and in the
 * store: the owner took the site down, and no later request serves it.
 * Only a lookup that no resolver answered leaves the last root in place.
 */
function refreshLink(domain: string): Promise<Root> {
  linkRefresh ??= resolveDnsLink(domain, { resolvers: DNS_RESOLVERS })
    .then(
      (answer) => keepLink(domain, answer),
      (error: unknown) => {
        if (!noAnswer(error)) {
          link = undefined
          hint = undefined
          // A page bound to the old root a moment ago reads it no longer.
          bound.clear()
          void store.delete?.(`dnslink/${domain}`).catch(() => undefined)
        }
        throw error
      }
    )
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
    ttl: clampTtl(answer.ttl),
    at: Date.now(),
    confirmed: true,
  }
  const saved = {
    cid: answer.cid.toString(),
    path: answer.path,
    ttl: link.ttl,
    at: link.at,
  }
  void store.set(
    `dnslink/${domain}`,
    new TextEncoder().encode(JSON.stringify(saved))
  )
  // A page's provider list that arrived before the name resolved is for this root or for none.
  if (earlySeed?.cid.equals(answer.cid) === true)
    gateway.network.seed(answer.cid, earlySeed.origins, earlySeed.complete)
  earlySeed = undefined
  return link.root
}

/** Whether a value is a list of path segments. */
const isPath = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((segment) => typeof segment === 'string')

/**
 * Read the stored DNSLink answer into memory, once, as a hint. Page script
 * can write the store, so the record never counts as a DNS answer: the next
 * navigation asks DNS, and the record is used only when no resolver answers.
 * A stored page can therefore not keep the name on its own CID.
 */
function loadLink(domain: string): Promise<void> {
  // Once for each worker. A second read could bring the record back after DNS said the name
  // has none: the removal from the store may still be on its way when the read starts.
  hintLoad ??= readHint(domain)
  return hintLoad
}
let hintLoad: Promise<void> | undefined
/** The stored record that is being read. A DNS answer of any kind clears it, and the read then sets nothing. */
let hint: object | undefined

/** Read the stored DNSLink record into {@link link}, unless DNS answers first. */
async function readHint(domain: string): Promise<void> {
  if (link != null) return
  const reading = {}
  hint = reading
  const saved = await store.get(`dnslink/${domain}`).catch(() => undefined)
  if (saved == null || link != null || hint !== reading) return
  try {
    const { cid, path, ttl } = JSON.parse(new TextDecoder().decode(saved)) as {
      cid: string
      path: unknown
      ttl: unknown
    }
    if (!isPath(path)) return
    link = {
      root: { cid: CID.parse(cid), base: path },
      ttl: clampTtl(ttl),
      at: 0,
      confirmed: false,
    }
  } catch {
    // A record this version cannot read is asked again.
  }
}

/** The root each open page was loaded from, by client id. */
const bound = new Map<string, Root>()

/** Remember the root a page's document came from. Past {@link MAX_BOUND_CLIENTS}, the pages that have closed are forgotten. */
function bind(clientId: string, root: Root): void {
  if (clientId === '') return
  bound.set(clientId, root)
  if (bound.size <= MAX_BOUND_CLIENTS || pruning) return
  pruning = true
  void self.clients
    .matchAll({ includeUncontrolled: true })
    .then((open) => {
      const ids = new Set(open.map((client) => client.id))
      // A navigation's page is not a client yet, so the newest entries stay.
      const old = [...bound.keys()].slice(0, -MAX_BOUND_CLIENTS)
      for (const id of old) if (!ids.has(id)) bound.delete(id)
    })
    .catch(() => undefined)
    .finally(() => {
      pruning = false
    })
}
let pruning = false

/** Whether an error says that no DNS resolver answered, as when the browser is offline. */
const noAnswer = (error: unknown): boolean =>
  error instanceof RetrievalError && error.code === 'unavailable'

/**
 * The content this origin serves now. A CID origin never changes. A DNSLink
 * name is asked again only on a navigation. When the last answer came from
 * DNS, the navigation waits a moment for a fresh one and then uses the last.
 *
 * When all the worker has is the stored record, every request waits for
 * DNS, a navigation or not, because page script can write that record. It
 * is used only when no resolver answers, which keeps a visited site working
 * offline. A name that DNS says has no record is an error, and its last
 * root is forgotten.
 *
 * Every other request of a page reads the root its document was loaded
 * from, so a fresh answer that lands in the middle of a page load changes
 * the next navigation and not this page. A page that was open before the
 * worker restarted is bound to what DNS says then, which is another release
 * when the name changed in between. The binding cannot be stored, because
 * page script could write it.
 *
 * @param event - The request. A navigation binds its page to the root it gets.
 * @throws {RetrievalError} When the name resolves to nothing and no earlier answer is kept.
 */
async function currentRoot(event: FetchEvent): Promise<Root> {
  if (site == null)
    throw new RetrievalError('not-found', 'This host serves no content')
  if (site.kind === 'cid') return { cid: site.cid, base: [] }
  if (site.kind === 'piece') {
    const { root } = await verifiedPiece(event, new URL(event.request.url))
    if (root == null)
      throw new RetrievalError('not-found', 'This piece is one file')
    return { cid: root, base: [] }
  }
  const navigation = event.request.mode === 'navigate'
  if (!navigation) {
    const known = bound.get(event.clientId)
    if (known != null) return known
  }
  await loadLink(site.domain)
  let root: Root
  if (link == null) root = await refreshLink(site.domain)
  else if (
    link.confirmed &&
    (!navigation || Date.now() - link.at < link.ttl * 1000)
  )
    root = link.root
  else {
    const last = link.root
    const fresh = refreshLink(site.domain).catch((error: unknown) => {
      if (noAnswer(error)) return last
      throw error
    })
    if (link.confirmed) {
      const wait = new Promise<Root>((resolve) =>
        setTimeout(() => resolve(last), LINK_WAIT_MS)
      )
      // A slow answer still lands in `link`, and a slow "no record" still forgets the root.
      fresh.catch(() => undefined)
      root = await Promise.race([fresh, wait])
    } else root = await fresh
  }
  // A page that was open before the worker restarted is bound on its first request.
  bind(navigation ? event.resultingClientId : event.clientId, root)
  return root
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

/** The last provider list a page sent before the DNSLink name resolved. */
let earlySeed: { cid: CID; origins: string[]; complete: boolean } | undefined

self.addEventListener('message', (event) => {
  const message = event.data as ProvidersMessage | undefined
  if (message?.type !== 'fp-providers') return
  try {
    const cid = CID.parse(message.cid)
    // Only this origin's own root is seeded. Page script could otherwise fill the provider
    // lists, in memory and in the store, with a list for every CID it names.
    if (site == null || site.kind === 'piece') return
    const own = site.kind === 'cid' ? site.cid : link?.root.cid
    if (own == null) {
      // The name has not resolved yet. One list waits for the answer, and is used only when the answer is its CID.
      if (Array.isArray(message.origins))
        earlySeed = {
          cid,
          origins: message.origins.slice(0, 16),
          complete: message.complete === true,
        }
      return
    }
    if (!own.equals(cid)) return
    gateway.network.seed(cid, message.origins, message.complete === true)
  } catch {
    // A message that names no CID seeds nothing.
  }
})

/** Headers that describe the response on the wire, not the copy the worker keeps. */
const WIRE_HEADERS = new Set([
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'link',
])

/** The shell as the server last sent it, kept in the worker's memory. */
let shellCopy:
  | { body: ArrayBuffer; headers: [string, string][]; at: number }
  | undefined

/**
 * Fetch the shell and keep it in memory. Any path outside `/_fp/` returns it.
 *
 * @param cache - `no-cache` asks the server. `force-cache` takes the HTTP cache's copy when it has one.
 */
async function loadShell(
  cache: 'no-cache' | 'force-cache'
): Promise<Response | undefined> {
  const response = await fetch('/', { cache })
  const type = response.headers.get('content-type') ?? ''
  if (!response.ok || !type.includes('text/html')) return undefined
  shellCopy = {
    body: await response.arrayBuffer(),
    // The body is already decoded, and the preloads are for the browser's own first request.
    headers: [...response.headers].filter(
      ([name]) => !WIRE_HEADERS.has(name.toLowerCase())
    ),
    // A copy from the HTTP cache may be old, so it is checked on the next use.
    at: cache === 'no-cache' ? Date.now() : 0,
  }
  return shellResponse()
}

/** A response from the copy in memory. */
function shellResponse(): Response | undefined {
  if (shellCopy == null) return undefined
  return new Response(shellCopy.body.slice(0), { headers: shellCopy.headers })
}

/**
 * The app shell: from memory at once, checked against the server at most
 * once a minute. A worker that has just started takes the HTTP cache's copy,
 * which also works offline, and checks it in the background.
 */
async function shell(event: FetchEvent): Promise<Response> {
  const refresh = (): void => {
    if (Date.now() - (shellCopy?.at ?? 0) > SHELL_REFRESH_MS)
      event.waitUntil(loadShell('no-cache').catch(() => undefined))
  }
  const kept = shellResponse()
  if (kept != null) {
    refresh()
    return kept
  }
  const cached = await loadShell('force-cache').catch(() => undefined)
  if (cached != null) {
    refresh()
    return cached
  }
  return new Response('filecoin.page is offline', { status: 503 })
}

/** The code and message of any error, in the shape the page reads. */
function apiError(error: unknown): ApiError {
  if (error instanceof RetrievalError)
    return { code: error.code, message: error.message }
  if (error instanceof PathError)
    return { code: 'not-found', message: error.message }
  return { code: 'failed', message: 'The request failed' }
}

const statusOf = (error: unknown): number =>
  error instanceof RetrievalError
    ? STATUS[error.code]
    : error instanceof PathError
      ? 400
      : 500

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    },
  })

/** `GET /_fp/api/stat`. */
async function stat(event: FetchEvent, url: URL): Promise<Response> {
  const { signal } = event.request
  /** Set when a guessed name is missing, which is an answer and not a failure. */
  let missed = false
  /** The site's root and the path under it, once they are known. A `_redirects` rule needs both. */
  let found: { root: Root; own: string[] } | undefined
  try {
    const own = pathSegments(url.searchParams.get('path') ?? '/')
    if (loader != null) {
      const file = await verifiedPiece(event, url)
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
        const answer = await statByRule(found.root, found.own, url, signal)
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
 * routers list its CAR's root. A root has the providers
 * the routers list, the one that answers first ahead of the others.
 */
async function providers(event: FetchEvent, url: URL): Promise<Response> {
  try {
    if (loader != null) {
      const file = await verifiedPiece(event, url)
      return json({
        providers: [{ origin: file.provider }],
        ...(file.root != null &&
          url.searchParams.has(PROVIDERS_ROOT_PARAM) &&
          (await rootListed(file.root)) && { rootListed: true as const }),
      } satisfies ProvidersReply)
    }
    const { cid } = await currentRoot(event)
    const listed = gateway.network.providers(cid)
    return json({
      providers: listed.origins.map((origin) =>
        listed.fallbacks.has(origin) ? { origin, fallback: true } : { origin }
      ),
    } satisfies ProvidersReply)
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
 * The response of an opened file: 200, or 206 for a range.
 *
 * @param status - The status of a whole file, such as a `_redirects` rule's 404.
 */
function fileResponse(
  file: OpenFile,
  request: Request,
  url: URL,
  status = 200
): Response {
  const { stat: info, start, end, partial } = file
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
  })
  if (site?.kind === 'cid' || site?.kind === 'dnslink')
    headers.set(
      'x-ipfs-path',
      `${site.kind === 'dnslink' ? `/ipns/${site.domain}` : `/ipfs/${site.cid}`}${url.pathname === '/' ? '' : url.pathname}`
    )
  if (partial)
    headers.set('content-range', `bytes ${start}-${end - 1}/${info.size}`)
  if (asksDownload(url)) {
    // An empty `?filename=` names nothing, so the path's last segment is used.
    const name =
      url.searchParams.get('filename') ||
      pathSegments(url.pathname).at(-1) ||
      info.cid
    headers.set('content-disposition', attachment(name))
  }
  if (request.method === 'HEAD') {
    void file.body.cancel()
    return new Response(null, { status: partial ? 206 : status, headers })
  }
  return new Response(file.body, { status: partial ? 206 : status, headers })
}

/**
 * A `Content-Disposition` header that saves a file under a name. The name
 * is sent twice: as `filename*`, percent-encoded UTF-8, and as an ASCII
 * `filename` for a client that does not read the first.
 *
 * @see https://www.rfc-editor.org/rfc/rfc8187#section-3.2.1
 * @see https://www.rfc-editor.org/rfc/rfc6266#section-4.3
 *
 * @param name - The file name, in any characters.
 */
function attachment(name: string): string {
  // `encodeURIComponent` leaves these five as they are, and RFC 8187 does not allow them unencoded.
  const encoded = encodeURIComponent(name).replace(
    /['()*!]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  )
  // A quoted string can hold neither a quote nor a backslash without an escape, so both become `_`.
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

/**
 * Open the file of a request, with its range. HEAD never gets here, so the
 * range is a GET's. It applies only while `If-Range` names the file's current ETag. On a DNSLink
 * origin the name can point at a new release between two requests, and a
 * resumed download would otherwise join bytes of two files.
 *
 * @see https://www.rfc-editor.org/rfc/rfc9110#section-13.1.5
 */
async function openRanged(
  cid: CID,
  segments: readonly string[],
  request: Request
): ReturnType<Gateway['open']> {
  const { signal } = request
  const range = parseRange(request.headers.get('range'))
  const ifRange = request.headers.get('if-range')
  if (range == null || ifRange == null)
    return await gateway.open(cid, segments, { range, index: true, signal })
  // The ETag is read with the metadata alone, so the file is opened once.
  let info = await gateway.stat(cid, segments, signal)
  if (info.kind === 'directory' && info.index === true)
    info = await gateway.stat(cid, [...segments, 'index.html'], signal)
  return await gateway.open(cid, segments, {
    range: ifRange === `"${info.cid}"` ? range : undefined,
    index: true,
    signal,
  })
}

/**
 * Whether this CID origin's root is a folder that holds an encrypted
 * envelope. The root never changes, so the answer is found once for each
 * worker. A lookup that fails counts as yes for that request and is asked
 * again by the next one.
 */
function holdsEnvelope(cid: CID): Promise<boolean> {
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
let envelope: Promise<boolean> | undefined

/** Site roots whose `_redirects` rules are kept, at most. A DNSLink name brings a new root with each release. */
const MAX_RULE_ROOTS = 8

/** The `_redirects` rules of each site root, by {@link ruleKey}: `undefined` for a root without the file. */
const ruleBook = new Map<string, Promise<RedirectRule[] | undefined>>()

/** The key of a site root in {@link ruleBook}. */
const ruleKey = ({ cid, base }: Root): string =>
  [cid.toString(), ...base].join('/')

/**
 * The rules of a site's `_redirects` file, read once for each root. A root
 * never changes, so neither do its rules. A read that fails is tried again
 * by the next request.
 *
 * @see https://specs.ipfs.tech/http-gateways/web-redirects-file/
 * @throws {RetrievalError} `bad-redirects` when the file is not a file, is too large, or does not parse.
 */
function siteRules(root: Root): Promise<RedirectRule[] | undefined> {
  const key = ruleKey(root)
  let rules = ruleBook.get(key)
  if (rules == null) {
    rules = readRules(root).catch((error: unknown) => {
      // A broken file stays broken. Any other failure is tried again.
      if (!(error instanceof RetrievalError && error.code === 'bad-redirects'))
        ruleBook.delete(key)
      throw error
    })
    ruleBook.set(key, rules)
    for (const oldest of ruleBook.keys()) {
      if (ruleBook.size <= MAX_RULE_ROOTS) break
      ruleBook.delete(oldest)
    }
  }
  return rules
}

/** Whether each site root has a `_redirects` file, by {@link ruleKey}. */
const ruleFiles = new Map<string, Promise<boolean>>()

/**
 * Whether a site root has a `_redirects` file, without reading it. At the
 * root CID the root's block answers, which the shell asks for next in any
 * case. A lookup that fails counts as yes for that request.
 */
function hasRulesFile(root: Root): Promise<boolean> {
  const key = ruleKey(root)
  let found = ruleFiles.get(key)
  if (found == null) {
    const { cid, base } = root
    found = (
      base.length === 0
        ? gateway.has(cid, REDIRECTS_FILE)
        : gateway.stat(cid, [...base, REDIRECTS_FILE]).then(
            () => true,
            (error: unknown) => {
              if (namesNothing(error)) return false
              throw error
            }
          )
    ).catch(() => {
      ruleFiles.delete(key)
      return true
    })
    ruleFiles.set(key, found)
    for (const oldest of ruleFiles.keys()) {
      if (ruleFiles.size <= MAX_RULE_ROOTS) break
      ruleFiles.delete(oldest)
    }
  }
  return found
}

/** Read and parse the `_redirects` file of a site root. */
async function readRules({
  cid,
  base,
}: Root): Promise<RedirectRule[] | undefined> {
  const path = [...base, REDIRECTS_FILE]
  // At the root CID the root's block says whether the file is there, so no provider is asked for a file most sites lack.
  if (base.length === 0 && !(await gateway.has(cid, REDIRECTS_FILE)))
    return undefined
  let info: Stat
  try {
    info = await gateway.stat(cid, path)
  } catch (error) {
    if (error instanceof RetrievalError && error.code === 'not-found')
      return undefined
    throw error
  }
  if (info.kind !== 'file')
    throw new RetrievalError(
      'bad-redirects',
      `${REDIRECTS_FILE} is a folder, not a file`
    )
  if (info.size > MAX_REDIRECTS_BYTES)
    throw new RetrievalError(
      'bad-redirects',
      `${REDIRECTS_FILE}: the file is ${info.size} bytes, and the limit is ${MAX_REDIRECTS_BYTES} (64 KiB)`
    )
  const opened = await gateway.open(cid, path)
  if (!('body' in opened))
    throw new RetrievalError(
      'bad-redirects',
      `${REDIRECTS_FILE} is a folder, not a file`
    )
  const bytes = new Uint8Array(await new Response(opened.body).arrayBuffer())
  try {
    return parseRedirects(bytes)
  } catch (error) {
    if (error instanceof RedirectsError)
      throw new RetrievalError(
        'bad-redirects',
        `${REDIRECTS_FILE}: ${error.message}`,
        { cause: error }
      )
    throw error
  }
}

/** Whether a failure says that the path names nothing, the one failure a `_redirects` rule can answer. */
const namesNothing = (error: unknown): boolean =>
  error instanceof RetrievalError && error.code === 'not-found'

/**
 * What the site's `_redirects` says about a path that names nothing, or
 * `undefined` when the site has no such file or no rule matches.
 *
 * @param own - The path's segments under the site's root.
 * @throws {RetrievalError} `bad-redirects` for a broken file, or the failure that kept it from being read.
 */
async function ruleFor(
  root: Root,
  own: readonly string[],
  url: URL
): Promise<RedirectMatch | undefined> {
  const rules = await siteRules(root)
  return rules == null ? undefined : matchRedirects(rules, own, url.search)
}

/**
 * The absolute URL of a rule's redirect. An `ipfs://` or `ipns://` target
 * goes through the apex, which sends it to the origin of its CID or name.
 */
function redirectUrl(location: string, url: URL): string {
  if (location.startsWith('/')) return `${url.origin}${location}`
  const target = new URL(location)
  if (
    (target.protocol === 'ipfs:' || target.protocol === 'ipns:') &&
    site != null
  ) {
    const namespace = target.protocol.slice(0, -1)
    // A URL with a scheme the browser does not know keeps its host as written.
    return `${url.protocol}//${site.base}/${namespace}/${target.host}${target.pathname === '' ? '/' : target.pathname}${target.search}${target.hash}`
  }
  return target.href
}

/**
 * The segments of the file a rule serves, under the site's root.
 *
 * @throws {RetrievalError} `bad-redirects` when the target climbs above the root.
 */
function ruleTarget(path: string): string[] {
  try {
    return pathSegments(path)
  } catch {
    throw new RetrievalError(
      'bad-redirects',
      `${REDIRECTS_FILE}: the target ${path} leaves the site`
    )
  }
}

/**
 * Answer a request whose path names nothing with the site's `_redirects`:
 * a redirect, or the file a rule serves with the rule's status. A page
 * whose file opens in a viewer gets the shell, which asks
 * `/_fp/api/stat` about the same path. A rule whose file is missing as
 * well answers nothing: rules are applied once, as the spec says.
 *
 * @returns The response, or `undefined` when no rule applies.
 */
async function contentByRule(
  event: FetchEvent,
  url: URL,
  root: Root,
  own: readonly string[]
): Promise<Response | undefined> {
  const { request } = event
  const match = await ruleFor(root, own, url)
  if (match == null) return undefined
  if (match.kind === 'redirect')
    return Response.redirect(redirectUrl(match.location, url), match.status)
  const segments = [...root.base, ...ruleTarget(match.path)]
  const status = match.status
  const page = request.mode === 'navigate' && request.destination === 'document'
  const wantsBytes = asksDownload(url)
  try {
    if (request.method === 'HEAD') {
      let info = await gateway.stat(root.cid, segments, request.signal)
      if (info.kind === 'directory' && info.index === true)
        info = await gateway.stat(
          root.cid,
          [...segments, 'index.html'],
          request.signal
        )
      if (info.kind === 'directory') return undefined
      const none = new ReadableStream<Uint8Array>({
        start: (controller) => controller.close(),
      })
      return fileResponse(
        { stat: info, start: 0, end: info.size, partial: false, body: none },
        request,
        url,
        status
      )
    }
    // A range applies to the file a rewrite serves. An error page is sent whole.
    const opened =
      status === 200
        ? await openRanged(root.cid, segments, request)
        : await gateway.open(root.cid, segments, {
            index: true,
            signal: request.signal,
          })
    if (!('body' in opened)) return undefined
    if (page && !wantsBytes && viewerKind(opened.stat.type ?? '') !== 'html') {
      void opened.body.cancel()
      return await shell(event)
    }
    return fileResponse(opened, request, url, status)
  } catch (error) {
    if (namesNothing(error)) return undefined
    throw error
  }
}

/**
 * The stat of a path that names nothing, as the site's `_redirects`
 * answers it, or `undefined` when no rule applies.
 */
async function statByRule(
  root: Root,
  own: readonly string[],
  url: URL,
  signal: AbortSignal
): Promise<StatReply | undefined> {
  // The query of the page's own address, which a redirect keeps. The stat request's own query holds the path.
  const page = new URL(url.origin)
  page.search = url.searchParams.get('search') ?? ''
  const match = await ruleFor(root, own, page)
  if (match == null) return undefined
  if (match.kind === 'redirect')
    return { redirect: redirectUrl(match.location, page) }
  try {
    const segments = [...root.base, ...ruleTarget(match.path)]
    let stat = await gateway.stat(root.cid, segments, signal)
    // The page stays at its own address, so a folder's page is the file it gets, not a folder to add a slash to.
    if (stat.kind === 'directory' && stat.index === true)
      stat = await gateway.stat(root.cid, [...segments, 'index.html'], signal)
    if (stat.kind === 'directory') return undefined
    return match.status === 200 ? { stat } : { stat, status: match.status }
  } catch (error) {
    if (namesNothing(error)) return undefined
    throw error
  }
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
    if (loader != null) {
      // A page's first request does not wait for the download: the shell shows how far it is.
      if (page && loader.verified == null) return await shell(event)
      const file = await verifiedPiece(event, url)
      if (file.kind === 'file') {
        const info = pieceFileStat(file, own)
        if (page && !wantsBytes && viewerKind(info.type ?? '') !== 'html')
          return await shell(event)
        return fileResponse(openPiece(file, info, request), request, url)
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
      if (!(await hasRulesFile(root))) return await shell(event)
      const info = await gateway.stat(cid, segments, request.signal)
      if (info.kind === 'file') return await shell(event)
    }
    if (request.method === 'HEAD') {
      // The metadata answers a HEAD. Opening the file would start a CAR of all its bytes.
      let info = await gateway.stat(cid, segments, request.signal)
      if (info.kind === 'directory' && info.index === true) {
        info = await gateway.stat(
          cid,
          [...segments, 'index.html'],
          request.signal
        )
        // The same answer as GET, which cannot open such an index either.
        if (info.kind === 'directory')
          throw new RetrievalError(
            'unsupported',
            'This directory has an index.html that is not a file'
          )
      }
      if (info.kind === 'directory') return new Response(null, { status: 404 })
      const none = new ReadableStream<Uint8Array>({
        start: (controller) => controller.close(),
      })
      return fileResponse(
        { stat: info, start: 0, end: info.size, partial: false, body: none },
        request,
        url
      )
    }
    const opened = await openRanged(cid, segments, request)
    if (!('body' in opened)) {
      if (page) return await shell(event)
      return new Response('This path is a directory', { status: 404 })
    }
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
    let failed = error
    if (found != null && namesNothing(error)) {
      try {
        const answer = await contentByRule(event, url, found.root, found.own)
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

/** The response of a request that failed: the error's status and message. */
function failure(error: unknown): Response {
  const headers = new Headers()
  if (error instanceof RetrievalError && error.size != null)
    headers.set('content-range', `bytes */${error.size}`)
  return new Response(apiError(error).message, {
    status: statusOf(error),
    headers,
  })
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
  let inside: string[]
  try {
    inside = pathSegments(url.pathname.slice(ENCRYPTED_PREFIX.length))
  } catch {
    return undefined
  }
  const [session, first] = inside
  return session == null
    ? undefined
    : { session, base: first == null ? [] : [first] }
}

/**
 * The policy of every decrypted response. A document made from one runs no
 * script and loads nothing from another site, because a request would tell
 * that site who opened the share. `sandbox` applies however the document is
 * opened: in the viewer's frame, or in a tab of its own. That covers an SVG
 * as much as an HTML page.
 *
 * @see https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/sandbox
 */
const DECRYPTED_CSP =
  "default-src 'self' data: blob: 'unsafe-inline'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-same-origin"

/** The page that holds each share session, by client id. Kept in memory only. */
const sessionPages = new Map<string, string>()

/**
 * The page that holds a share session. A session the worker does not know,
 * as after a restart, is found by asking every open page which sessions it
 * holds. The question names no session, so a stored page on the same origin
 * learns no id from it and cannot claim one: a session belongs to the first
 * page that names it.
 *
 * @param session - The session id from the request's path.
 */
async function sessionPage(
  session: string,
  signal: AbortSignal
): Promise<WindowClient | undefined> {
  if (!sessionPages.has(session)) {
    const pages = (await self.clients.matchAll({ type: 'window' })).filter(
      (page) => !new URL(page.url).pathname.startsWith(ENCRYPTED_PREFIX)
    )
    const ports: MessagePort[] = []
    await new Promise<void>((resolve) => {
      let waiting = pages.length
      /** End the wait: no timer, no listener, and no port stays behind. */
      const finish = (): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', finish)
        resolve()
      }
      // A page answers from memory, so a page that has not answered by now will not.
      const timer = setTimeout(finish, SESSIONS_TIMEOUT_MS)
      signal.addEventListener('abort', finish, { once: true })
      if (waiting === 0 || signal.aborted) {
        finish()
        return
      }
      for (const page of pages) {
        const { port1, port2 } = new MessageChannel()
        ports.push(port1)
        port1.onmessage = (event: MessageEvent<unknown>) => {
          const held = Array.isArray(event.data) ? event.data : []
          for (const id of held.slice(0, MAX_BOUND_CLIENTS))
            if (typeof id === 'string' && !sessionPages.has(id))
              sessionPages.set(id, page.id)
          if (--waiting === 0 || sessionPages.has(session)) finish()
        }
        const message: SessionsRequest = { type: 'fp-sessions', port: port2 }
        page.postMessage(message, [port2])
      }
    })
    for (const port of ports) port.close()
    for (const oldest of sessionPages.keys()) {
      if (sessionPages.size <= MAX_BOUND_CLIENTS) break
      if (oldest !== session) sessionPages.delete(oldest)
    }
  }
  const id = sessionPages.get(session)
  if (id == null) return undefined
  const page = await self.clients.get(id)
  if (page == null || page.type !== 'window') {
    // The page has closed, and its session went with it.
    sessionPages.delete(session)
    return undefined
  }
  return page as WindowClient
}

/**
 * Serve a decrypted file. The worker asks the page that holds the session,
 * which answers with a head and then chunks, one per pull, so a slow reader
 * slows the decryption instead of filling memory.
 */
async function relay(
  session: string,
  path: string[],
  request: Request
): Promise<Response> {
  const holder = await sessionPage(session, request.signal)
  const locked: ReadHead = {
    ok: false,
    status: 504,
    message: 'This share is locked. Open its link again.',
  }
  const head = request.method === 'HEAD'
  // The page that holds the session answers on a port of its own. One that has dropped the session answers 404.
  const answer =
    holder == null
      ? { head: locked }
      : await new Promise<{ head: ReadHead; port?: MessagePort }>((resolve) => {
          const { port1, port2 } = new MessageChannel()
          /** Give up on the head: the page is told to stop, and the port goes. */
          const giveUp = (): void => {
            clearTimeout(timer)
            request.signal.removeEventListener('abort', giveUp)
            port1.postMessage('cancel')
            port1.close()
            resolve({ head: locked })
          }
          const timer = setTimeout(giveUp, READ_TIMEOUT_MS)
          // A request the browser has cancelled does not wait for its head.
          request.signal.addEventListener('abort', giveUp, { once: true })
          port1.onmessage = (event: MessageEvent<ReadHead>) => {
            clearTimeout(timer)
            request.signal.removeEventListener('abort', giveUp)
            if (event.data.ok) resolve({ head: event.data, port: port1 })
            else {
              port1.close()
              resolve({ head: event.data })
            }
          }
          const message: ReadRequest = {
            type: 'fp-read',
            session,
            path,
            // A range applies to GET only. A decrypted file has no validator for `If-Range`
            // to match, so a request that sends one gets the whole file.
            range:
              head || request.headers.has('if-range')
                ? null
                : request.headers.get('range'),
            search: new URL(request.url).search,
            port: port2,
          }
          holder.postMessage(message, [port2])
        })
  const first = answer.head
  const port1 = answer.port
  // A rule of the share's `_redirects` sends the frame elsewhere in the same share, and nowhere
  // else. The check reads the URL as the browser will, after it resolves the path.
  if (!first.ok && first.location != null) {
    const target = new URL(first.location, self.location.origin)
    const inShare =
      target.origin === self.location.origin &&
      target.pathname.startsWith(`${ENCRYPTED_PREFIX}${session}/`)
    if (inShare && [301, 302, 303, 307, 308].includes(first.status))
      return Response.redirect(target.href, first.status)
    return new Response('Not found', {
      status: 404,
      headers: { 'cache-control': 'no-store' },
    })
  }
  if (!first.ok || port1 == null) {
    const headers = new Headers({ 'cache-control': 'no-store' })
    if (!first.ok && first.size != null)
      headers.set('content-range', `bytes */${first.size}`)
    return new Response(first.ok ? '' : first.message, {
      status: first.ok ? 500 : first.status,
      headers,
    })
  }
  /** Tell the page to stop, and let go of the port. */
  const stop = (): void => {
    port1.postMessage('cancel')
    port1.close()
  }
  const url = new URL(request.url)
  if (first.directory && !url.pathname.endsWith('/')) {
    // The page's relative links resolve against the folder only when its URL ends with a slash.
    stop()
    return Response.redirect(`${url.origin}${url.pathname}/${url.search}`, 302)
  }
  const headers = new Headers({
    'content-type': contentTypeHeader(first.type),
    'content-length': String(first.end - first.start),
    'accept-ranges': 'bytes',
    // Decrypted bytes stay out of every cache.
    'cache-control': 'no-store',
    'content-security-policy': DECRYPTED_CSP,
    'x-content-type-options': 'nosniff',
    // A decrypted page opened in a tab of its own would otherwise name this origin, and so the share's CID, to every site it links to.
    'referrer-policy': 'no-referrer',
  })
  if (asksDownload(url))
    headers.set(
      'content-disposition',
      attachment(url.searchParams.get('filename') || path.at(-1) || 'download')
    )
  if (first.partial)
    headers.set(
      'content-range',
      `bytes ${first.start}-${first.end - 1}/${first.size}`
    )
  const status = first.partial ? 206 : (first.status ?? 200)
  if (head) {
    // Nothing is read, so the page's side of the read is told to stop.
    stop()
    return new Response(null, { status, headers })
  }
  const owner = holder
  /** Ends the wait of the pull under way, however the stream ends. */
  let release: (() => void) | undefined
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        return new Promise<void>((resolve) => {
          let settled = false
          /** One way out for a chunk, the end, a cancel, and a page that closed. */
          const done = (finish?: () => void): void => {
            if (settled) return
            settled = true
            clearInterval(watch)
            release = undefined
            finish?.()
            resolve()
          }
          release = done
          // Decryption may wait on a slow provider, so the pull has no deadline of its own.
          // It ends when the page that decrypts has closed, which would leave it waiting for good.
          const watch = setInterval(() => {
            void self.clients.get(owner?.id ?? '').then((open) => {
              if (open != null) return
              done(() => {
                port1.close()
                controller.error(
                  new Error('The page that holds the key closed')
                )
              })
            })
          }, PAGE_CHECK_MS)
          port1.onmessage = (event: MessageEvent<ReadChunk>) => {
            const chunk = event.data
            done(() => {
              if ('bytes' in chunk) controller.enqueue(chunk.bytes)
              else {
                if ('error' in chunk) controller.error(new Error(chunk.error))
                else controller.close()
                port1.close()
              }
            })
          }
          port1.postMessage('pull')
        })
      },
      cancel() {
        release?.()
        stop()
      },
    },
    { highWaterMark: 0 }
  )
  return new Response(body, { status, headers })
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
  if (path === PIECE_PATH) event.respondWith(pieceStatus(event, url))
  else if (path === PIECE_RAW_PATH && loader != null)
    event.respondWith(pieceDownload(event, url))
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
