/**
 * The app shell's entry. It is the only script a first visit loads before
 * content: it finds providers, starts the service worker, and then either
 * hands the tab to the stored web page or opens the file browser.
 *
 * @module
 */

import './styles.css'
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
} from '../shared/protocol.ts'
import { h } from './dom.ts'
import { showError } from './error.ts'
import { rendersAsPage, storedSource } from './source.ts'
import { AppError, ensureServiceWorker, statPath } from './sw-client.ts'

const app = document.getElementById('app') as HTMLElement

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
      onProvider(origin) {
        origins.push(origin)
        // The first provider is enough to start. The worker's own lookup fills in the rest later.
        resolve(origins)
      },
    }).finally(() => resolve(origins))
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

/** Open the content of this origin: a root CID, or what a DNSLink name points at. */
async function openContent(site: Site): Promise<void> {
  const firstVisit = navigator.serviceWorker?.controller == null
  const early = firstVisit ? prepare(site) : undefined
  await ensureServiceWorker()
  listenForReads()
  const message = await early
  if (message != null) navigator.serviceWorker.controller?.postMessage(message)
  if (site.kind === 'cid' && location.hash.startsWith('#v1/')) {
    const { openShareFromLocation } = await import('./encrypted.ts')
    await openShareFromLocation(app, site.cid)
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
  if (root.encrypted === true && site.kind === 'cid') {
    const { showUnlock } = await import('./encrypted.ts')
    showUnlock(app, site.cid)
    return
  }
  const { openExplorer } = await import('./explorer.ts')
  const title = site.kind === 'cid' ? site.cid.toString() : site.domain
  await openExplorer(app, storedSource(title, root), path)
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
  const { showHome } = await import('./home.ts')
  showHome(app)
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
  app.replaceChildren(h('main', { class: 'center' }))
  showError(app.firstElementChild as HTMLElement, error)
})
