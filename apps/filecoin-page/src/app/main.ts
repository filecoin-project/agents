/**
 * The app shell's entry. It is the only script a first visit loads before
 * content: it finds providers, starts the service worker, and then either
 * hands the tab to the stored web page or opens the file browser. It draws
 * nothing itself. Each screen is a React module in a chunk of its own. The
 * file browser starts to load while the providers answer, so a stored web
 * page's first visit downloads it without using it.
 *
 * @module
 */

import { CID } from 'multiformats/cid'
import { isDomain, resolveDnsLink } from '../ipfs/dnslink.ts'
import { findProviders } from '../ipfs/routing.ts'
import {
  asksDownload,
  contentUrl,
  dnslinkUrl,
  HELP_PATH,
  originUrl,
  parseSiteHost,
  pathSegments,
  type Site,
} from '../shared/address.ts'
import { ALLOW_HTTP, DNS_RESOLVERS, ROUTERS } from '../shared/config.ts'
import {
  BAD_PIECE_ADDRESS_MESSAGE,
  isLegacyPiece,
  LARGE_PIECE_ADDRESS_MESSAGE,
  LEGACY_PIECE_MESSAGE,
  parsePiece,
  pieceLabel,
} from '../shared/piece.ts'
import {
  BROWSE_PREFIX,
  ENVELOPE_NAME,
  type ProvidersMessage,
  type ReadRequest,
  type SessionsRequest,
  SHARE_PATH,
  type Stat,
} from '../shared/protocol.ts'
import { type PieceOrigin, rendersAsPage, storedSource } from './source.ts'
import {
  AppError,
  ensureServiceWorker,
  fromApi,
  pieceStatus,
  statPath,
} from './sw-client.ts'

/** The pages that serve decrypted files, by session. The encrypted module adds to it. */
export const sessions = new Map<string, (request: ReadRequest) => void>()

/** Answer the service worker's reads of decrypted files. A session this page does not hold is a 404. */
function listenForReads(): void {
  navigator.serviceWorker?.addEventListener('message', (event) => {
    const request = event.data as ReadRequest | SessionsRequest | undefined
    if (request?.type === 'fp-sessions') {
      request.port.postMessage([...sessions.keys()])
      return
    }
    if (request?.type !== 'fp-read') return
    const serve = sessions.get(request.session)
    if (serve == null)
      request.port.postMessage({ ok: false, status: 404, message: 'Not found' })
    else serve(request)
  })
}

/**
 * Look up providers from the page while the service worker installs, and
 * hand them to the worker. On a first visit the two run side by side, so the
 * worker's first request already knows where to fetch.
 */
function findProvidersEarly(
  cid: CID
): Promise<Pick<ProvidersMessage, 'origins' | 'complete'>> {
  const origins: string[] = []
  return new Promise((resolve) => {
    let complete = false
    void findProviders(cid, {
      routers: ROUTERS,
      allowHttp: ALLOW_HTTP,
      // The Worker's `Link` headers started these requests before this script loaded.
      preloaded: true,
      onProvider(origin) {
        origins.push(origin)
        // One router's answer is enough to start. A preloaded answer arrives whole, so the
        // other providers it lists follow in the same task, and the worker can race two of them.
        if (origins.length === 1)
          setTimeout(() => resolve({ origins: [...origins] }), 0)
      },
    })
      .then(
        (answered) => {
          complete = answered
        },
        () => undefined
      )
      .finally(() => {
        // With no gateway listed, the worker learns that the routers were asked, and does not ask again.
        resolve({ origins: [...origins], complete })
        // The slower router may list more. They become the fallbacks of later requests.
        navigator.serviceWorker?.controller?.postMessage({
          type: 'fp-providers',
          cid: cid.toString(),
          origins,
          complete,
        } satisfies ProvidersMessage)
      })
  })
}

/** The path the address bar names, without the browse prefix. */
function currentPath(): { path: string[]; browse: boolean } {
  const { pathname } = location
  // The entry of a share link names the root. Without the link it shows what the root holds.
  if (pathname === SHARE_PATH) return { path: [], browse: true }
  const browse =
    pathname === BROWSE_PREFIX || pathname.startsWith(`${BROWSE_PREFIX}/`)
  return {
    path: pathSegments(
      browse ? pathname.slice(BROWSE_PREFIX.length) : pathname
    ),
    browse,
  }
}

/**
 * What the worker needs to start fast, found while it installs: the
 * providers of the root CID and, for a DNSLink name, what the name points at.
 */
async function prepare(
  site: Exclude<Site, { kind: 'piece' }>
): Promise<ProvidersMessage | undefined> {
  if (site.kind === 'cid')
    return {
      type: 'fp-providers',
      cid: site.cid.toString(),
      ...(await findProvidersEarly(site.cid)),
    }
  // A name that does not resolve here is resolved again by the worker, which reports the error.
  const link = await resolveDnsLink(site.domain, {
    resolvers: DNS_RESOLVERS,
  }).catch(() => undefined)
  if (link == null) return undefined
  return {
    type: 'fp-providers',
    cid: link.cid.toString(),
    ...(await findProvidersEarly(link.cid)),
  }
}

/**
 * Whether the root is an encrypted upload opened without its share link: the
 * envelope itself, or a folder that holds one under {@link ENVELOPE_NAME}.
 * The folder's listing is already cached, so the check costs a request only
 * when that file exists.
 */
async function holdsEnvelope(
  root: Stat,
  path: readonly string[]
): Promise<boolean> {
  if (root.encrypted === true) return true
  if (root.kind !== 'directory' || path.length > 0) return false
  const envelope = await statPath([ENVELOPE_NAME], true).catch(() => undefined)
  return envelope?.encrypted === true
}

/**
 * Take the share link out of the address bar. The link is returned whole,
 * and its key, the `&k=` field of the fragment, is removed from the address
 * at once. A reload, the history, and a copy of the address then no longer
 * carry the key. Only the fragment is rewritten, so a `&k=` in the query is
 * left alone.
 *
 * @returns The address as it was, with the key.
 */
export function takeShareLink(): string {
  const link = location.href
  const kept = location.hash.replace(/&k=[^&]*/g, '')
  if (kept !== location.hash) {
    // Built from the whole URL: a path alone that starts with `//` would be read as a host,
    // the call would throw, and the key would stay where it is.
    const next = new URL(link)
    next.hash = kept
    history.replaceState(
      { ...(history.state as object | null), keyRemoved: true },
      '',
      next
    )
  }
  return link
}

/** Where the last reload for a stored page is noted, so one URL never reloads in a loop. */
const RELOAD_KEY = 'fp-reload'
/** Milliseconds within which a second reload of one URL counts as a loop. */
const RELOAD_LOOP_MS = 10_000

/**
 * Reload the page, unless this URL was reloaded a moment ago. A second
 * reload would mean the service worker answers this URL with the shell
 * again, and the page would reload without end.
 *
 * @returns Whether the page reloads.
 */
function reloadOnce(): boolean {
  try {
    const [href, at] = (sessionStorage.getItem(RELOAD_KEY) ?? '').split(' ')
    if (href === location.href && Date.now() - Number(at) < RELOAD_LOOP_MS)
      return false
    sessionStorage.setItem(RELOAD_KEY, `${location.href} ${Date.now()}`)
  } catch {
    // Without session storage only a first visit reloads.
    if (!firstLoad) return false
  }
  location.reload()
  return true
}

/** Whether no service worker controlled this page when its script started. */
const firstLoad = navigator.serviceWorker?.controller == null

/** Milliseconds between two questions about a piece that is on its way. */
const PIECE_POLL_MS = 400

/**
 * Wait for this origin's piece: the service worker downloads and checks it,
 * and the page shows how far it is. Each question also keeps the worker
 * running, which a browser stops when no request reaches it for a while.
 *
 * @param shareLink - The share link the page opened with, whose key is no longer in the address bar.
 * @returns The piece, or `undefined` when the page is leaving for the origin of the CAR's IPFS root.
 * @throws {AppError} When the piece cannot be loaded.
 */
async function waitForPiece(
  site: Extract<Site, { kind: 'piece' }>,
  shareLink: string | undefined
): Promise<PieceOrigin | undefined> {
  let screen: typeof import('./piece.tsx') | undefined
  for (let first = true; ; first = false) {
    const { piece, status } = await pieceStatus(first)
    if (status.phase === 'failed') throw fromApi(status.error)
    if (status.phase === 'ready')
      return { cid: piece, size: status.size, provider: status.provider }
    if (status.phase === 'redirect') {
      // The link's own hints are for the piece, and the root's origin has no use for them.
      const next = new URL(location.href)
      next.searchParams.delete('network')
      next.searchParams.delete('provider')
      const fragment =
        shareLink == null ? next.hash : shareLink.slice(shareLink.indexOf('#'))
      location.replace(
        contentUrl(
          CID.parse(status.root),
          site.base,
          location.protocol,
          `${next.pathname}${next.search}${fragment}`
        )
      )
      return undefined
    }
    // A piece that is ready at the first question shows no progress screen.
    if (!first) {
      screen ??= await import('./piece.tsx')
      screen.showPieceProgress(piece, status)
    }
    await new Promise((resolve) => setTimeout(resolve, PIECE_POLL_MS))
  }
}

/** Open the content of this origin: a root CID, what a DNSLink name points at, or a piece. */
async function openContent(site: Site): Promise<void> {
  // First of all: the key leaves the address bar before the shell makes any request
  // or waits for anything. The key is in the fragment, which the browser never sends to a server.
  const shareLink =
    site.kind !== 'dnslink' && location.hash.startsWith('#v1/')
      ? takeShareLink()
      : undefined
  const firstVisit = navigator.serviceWorker?.controller == null
  const early = firstVisit && site.kind !== 'piece' ? prepare(site) : undefined
  await ensureServiceWorker()
  let piece: PieceOrigin | undefined
  if (site.kind === 'piece') {
    piece = await waitForPiece(site, shareLink)
    if (piece == null) return
  }
  // Every outcome but a stored web page's first visit draws a screen, so the
  // screens load while the providers answer. That one visit fetches them unused.
  // The browser's HTTP cache keeps them for the next visit.
  if (shareLink != null) import('./encrypted.tsx').catch(() => undefined)
  import('./explorer.tsx').catch(() => undefined)
  listenForReads()
  const message = await early
  if (message != null) navigator.serviceWorker.controller?.postMessage(message)
  if (site.kind === 'cid' && shareLink != null) {
    const { openShare } = await import('./encrypted.tsx')
    await openShare(site.cid, shareLink)
    return
  }
  if (site.kind === 'piece' && shareLink != null) {
    // A share link names the root CID of the CAR, which the checked piece gives.
    const { openShare } = await import('./encrypted.tsx')
    await openShare(CID.parse((await statPath([])).cid), shareLink)
    return
  }
  const { path, browse } = currentPath()
  // The path first: its request brings the root's block with it, and the root then costs no request.
  const there = path.length === 0 ? undefined : await statPath(path)
  const root = await statPath([])
  const here = there ?? root
  /** The CID a share link for this origin names: the root CID, or the root of a piece's CAR. */
  const own =
    site.kind === 'cid'
      ? site.cid
      : site.kind === 'piece'
        ? CID.parse(root.cid)
        : undefined
  // Before the reload below: a root with an `index.html` beside an envelope gets the shell from
  // the worker again, and would reload once for nothing.
  const locked = own != null && (await holdsEnvelope(root, path))
  const download =
    !browse && here.kind === 'file' && asksDownload(new URL(location.href))
  if (download) {
    // A download link opened in a tab with no worker yet got this shell from the server. The
    // worker controls the origin now, so a frame's request for the same URL is answered with
    // the attachment, and the screen for the path opens around it.
    const frame = document.createElement('iframe')
    frame.hidden = true
    frame.src = location.href
    document.body.append(frame)
  }
  if (!locked && !browse && !download && rendersAsPage(here)) {
    if (here.kind === 'directory' && !location.pathname.endsWith('/')) {
      // A folder named like a file, such as `three.js`. With the slash the worker opens its index.
      // Built from the whole URL: a path alone that starts with `//` would be read as a host.
      const next = new URL(location.href)
      next.pathname += '/'
      location.replace(next)
      return
    }
    // The worker now controls the origin, so the same URL returns the stored page.
    // If it returned this shell a moment ago all the same, the viewer opens instead of a second reload.
    if (reloadOnce()) return
  }
  if (locked && own != null) {
    const { showUnlock } = await import('./encrypted.tsx')
    showUnlock(own, root.encrypted === true ? '/' : `/${ENVELOPE_NAME}`)
    return
  }
  const { openExplorer } = await import('./explorer.tsx')
  const title =
    site.kind === 'cid'
      ? site.cid.toString()
      : site.kind === 'piece'
        ? site.piece.toString()
        : site.domain
  openExplorer(storedSource(title, root, piece), path)
}

/** The apex: forward a share link or a path link to its own origin, else show the help page or the home page. */
async function openApex(): Promise<void> {
  if (location.hash.startsWith('#v1/')) {
    try {
      const cid = CID.parse(location.hash.slice(4).split('&')[0] ?? '')
      // The fragment moves with the redirect and never reaches a server.
      location.replace(
        contentUrl(
          cid,
          location.host,
          location.protocol,
          `${SHARE_PATH}${location.hash}`
        )
      )
      return
    } catch {
      // A fragment with no CID falls through to the home page, which says so.
    }
  }
  // A service worker from before 2026-12-04 answers these paths with the shell, so the page redirects too.
  const linked = /^\/(ipfs|ipns|piece)\/([^/]+)(\/.*)?$/.exec(location.pathname)
  if (linked != null && (linked[1] !== 'ipns' || isDomain(linked[2] ?? ''))) {
    const [, namespace, target = '', path = '/'] = linked
    const rest = `${path}${location.search}${location.hash}`
    const { host, protocol } = location
    /** What is wrong with a piece address, which the error screen shows. */
    let refused: [code: string, message: string] | undefined
    try {
      if (namespace === 'ipns')
        location.replace(dnslinkUrl(target, host, protocol, rest))
      else {
        const cid = CID.parse(target)
        const piece = parsePiece(cid)
        if (isLegacyPiece(cid)) refused = ['legacy-piece', LEGACY_PIECE_MESSAGE]
        else if (piece != null && pieceLabel(cid) == null)
          refused = ['bad-piece-address', LARGE_PIECE_ADDRESS_MESSAGE]
        else if (piece == null && namespace === 'piece')
          refused = ['bad-piece-address', BAD_PIECE_ADDRESS_MESSAGE]
        // A PieceCID goes to the piece's own origin, under either path.
        else location.replace(originUrl(cid, host, protocol, rest))
      }
      if (refused == null) return
    } catch {
      // A path that names nothing valid falls through to the home page, except under `/piece/`.
      if (namespace === 'piece')
        refused = ['bad-piece-address', BAD_PIECE_ADDRESS_MESSAGE]
    }
    if (refused != null) throw new AppError(...refused)
  }
  void ensureServiceWorker().catch(() => undefined)
  if (
    location.pathname === HELP_PATH ||
    location.pathname === `${HELP_PATH}/`
  ) {
    const { showHelp } = await import('./help.tsx')
    showHelp()
    return
  }
  const { showHome } = await import('./home.tsx')
  showHome()
}

// A lazy chunk that a new deployment removed: fetch the new shell and start again.
window.addEventListener('vite:preloadError', () => {
  void navigator.serviceWorker
    ?.getRegistration()
    .then((registration) => registration?.update())
    .finally(() => location.reload())
})

const site = parseSiteHost(location.host)
const start = site == null ? openApex() : openContent(site)
start.catch((error: unknown) => {
  // biome-ignore lint/suspicious/noConsole: an unexpected error is worth a stack trace in the console
  if (!(error instanceof AppError)) console.error(error)
  void import('./error.tsx').then(({ showError }) => showError(error))
})
