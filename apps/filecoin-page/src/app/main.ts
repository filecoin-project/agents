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
import { resolveDnsLink } from '../ipfs/dnslink.ts'
import { findProviders } from '../ipfs/routing.ts'
import {
  contentUrl,
  dnslinkUrl,
  parseSiteHost,
  pathSegments,
  type Site,
} from '../shared/address.ts'
import { ALLOW_HTTP, DNS_RESOLVERS, ROUTERS } from '../shared/config.ts'
import {
  BROWSE_PREFIX,
  type ProvidersMessage,
  type ReadRequest,
  type Stat,
} from '../shared/protocol.ts'
import { rendersAsPage, storedSource } from './source.ts'
import { AppError, ensureServiceWorker, statPath } from './sw-client.ts'

/** The pages that serve decrypted files, by session. The encrypted module adds to it. */
export const sessions = new Map<string, (request: ReadRequest) => void>()

/** Answer the service worker's reads of decrypted files. A session this page does not hold is a 404. */
function listenForReads(): void {
  navigator.serviceWorker?.addEventListener('message', (event) => {
    const request = event.data as ReadRequest | undefined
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
function findProvidersEarly(cid: CID): Promise<string[]> {
  const origins: string[] = []
  return new Promise((resolve) => {
    void findProviders(cid, {
      routers: ROUTERS,
      allowHttp: ALLOW_HTTP,
      // The Worker's `Link` headers started these requests before this script loaded.
      preloaded: true,
      onProvider(origin) {
        origins.push(origin)
        // One router's answer is enough to start. A preloaded answer arrives whole, so the
        // other providers it lists follow in the same task, and the worker can race two of them.
        if (origins.length === 1) setTimeout(() => resolve([...origins]), 0)
      },
    }).finally(() => {
      resolve([...origins])
      // The slower router may list more. They become the fallbacks of later requests.
      navigator.serviceWorker?.controller?.postMessage({
        type: 'fp-providers',
        cid: cid.toString(),
        origins,
      } satisfies ProvidersMessage)
    })
  })
}

/** The path the address bar names, without the browse prefix. */
function currentPath(): { path: string[]; browse: boolean } {
  const { pathname } = location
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
async function prepare(site: Site): Promise<ProvidersMessage | undefined> {
  if (site.kind === 'cid')
    return {
      type: 'fp-providers',
      cid: site.cid.toString(),
      origins: await findProvidersEarly(site.cid),
    }
  // A name that does not resolve here is resolved again by the worker, which reports the error.
  const link = await resolveDnsLink(site.domain, {
    resolvers: DNS_RESOLVERS,
  }).catch(() => undefined)
  if (link == null) return undefined
  return {
    type: 'fp-providers',
    cid: link.cid.toString(),
    origins: await findProvidersEarly(link.cid),
    link: { path: link.path, ttl: link.ttl },
  }
}

/**
 * The name an upload made as a folder gives its envelope. It is
 * `ENCRYPTED_FILE_NAME` of `@filecoin-project/encryption`, repeated here so
 * that the shell does not load that package.
 */
const ENVELOPE_NAME = 'encrypted.fee'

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
  if (root.kind !== 'directory' || root.index === true || path.length > 0)
    return false
  const envelope = await statPath([ENVELOPE_NAME]).catch(() => undefined)
  return envelope?.encrypted === true
}

/** Open the content of this origin: a root CID, or what a DNSLink name points at. */
async function openContent(site: Site): Promise<void> {
  const firstVisit = navigator.serviceWorker?.controller == null
  const early = firstVisit ? prepare(site) : undefined
  await ensureServiceWorker()
  // Every outcome but a stored web page's first visit draws a screen, so the
  // screens load while the providers answer. That one visit fetches them unused.
  // They load through the service worker, which keeps them for the next visit.
  const share = site.kind === 'cid' && location.hash.startsWith('#v1/')
  if (share) import('./encrypted.tsx').catch(() => undefined)
  import('./explorer.tsx').catch(() => undefined)
  listenForReads()
  const message = await early
  if (message != null) navigator.serviceWorker.controller?.postMessage(message)
  if (site.kind === 'cid' && location.hash.startsWith('#v1/')) {
    const { openShareFromLocation } = await import('./encrypted.tsx')
    await openShareFromLocation(site.cid)
    return
  }
  const { path, browse } = currentPath()
  const root = await statPath([])
  const here = path.length === 0 ? root : await statPath(path)
  if (!browse && rendersAsPage(here)) {
    // The worker now controls the origin, so the same URL returns the stored page.
    location.reload()
    return
  }
  if (site.kind === 'cid' && (await holdsEnvelope(root, path))) {
    const { showUnlock } = await import('./encrypted.tsx')
    showUnlock(site.cid, root.encrypted === true ? '/' : `/${ENVELOPE_NAME}`)
    return
  }
  const { openExplorer } = await import('./explorer.tsx')
  const title = site.kind === 'cid' ? site.cid.toString() : site.domain
  openExplorer(storedSource(title, root), path)
}

/** The apex: forward a share link or a path link to its own origin, else show the home page. */
async function openApex(): Promise<void> {
  if (location.hash.startsWith('#v1/')) {
    try {
      const cid = CID.parse(location.hash.slice(4).split('&')[0] ?? '')
      // The fragment moves with the redirect and never reaches a server.
      location.replace(
        contentUrl(cid, location.host, location.protocol, `/${location.hash}`)
      )
      return
    } catch {
      // A fragment with no CID falls through to the home page, which says so.
    }
  }
  // A service worker from before 2026-12-04 answers these paths with the shell, so the page redirects too.
  const linked = /^\/(ipfs|ipns)\/([^/]+)(\/.*)?$/.exec(location.pathname)
  if (linked != null) {
    const [, namespace, target = '', path = '/'] = linked
    const rest = `${path}${location.search}${location.hash}`
    const { host, protocol } = location
    try {
      location.replace(
        namespace === 'ipfs'
          ? contentUrl(CID.parse(target), host, protocol, rest)
          : dnslinkUrl(target, host, protocol, rest)
      )
      return
    } catch {
      // A path that names nothing valid falls through to the home page.
    }
  }
  void ensureServiceWorker().catch(() => undefined)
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
