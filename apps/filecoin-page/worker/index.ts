/**
 * The Cloudflare Worker of filecoin.page. It serves the app shell and never
 * touches content: the service worker fetches, verifies, and decrypts in the
 * browser.
 *
 * Static assets under `/_fp/` are served before the Worker runs. The Worker
 * answers what is left:
 *
 * - `filecoin.page/ipfs/{cid}/{path}` redirects to `{cid}.filecoin.page/{path}`.
 * - `filecoin.page/ipns/{domain}/{path}` redirects to the DNSLink name's own
 *   host, `{inlined-domain}.filecoin.page/{path}`.
 * - A path under `/_fp/` that reached the Worker is an asset that does not
 *   exist, and gets a 404. A shell with a 200 in its place could be cached as
 *   that asset. `/_fp/browse/` is the one exception: it is the file browser's
 *   own address, and gets the shell.
 * - Every other path, on every host, gets the shell. On a first visit the
 *   shell installs the service worker, which then answers the path. A
 *   navigation to a root CID's host also gets `Link` headers that preload
 *   the provider lookups.
 *
 * @see https://developers.cloudflare.com/workers/static-assets/routing/worker-script/
 * @module
 */

import { providersUrl } from '../src/ipfs/routing.ts'
import {
  cidLabel,
  contentUrl,
  dnslinkLabel,
  dnslinkUrl,
  parseCid,
  parseSiteHost,
} from '../src/shared/address.ts'
import { ROUTERS } from '../src/shared/config.ts'

/** The headers of every shell response. */
const SHELL_HEADERS: Record<string, string> = {
  'content-type': 'text/html; charset=utf-8',
  // The service worker keeps its own copy and revalidates it, so the shell is never stale for long.
  'cache-control': 'no-cache',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
}

/**
 * The shell's Content Security Policy. Blocks come from any https provider,
 * so `connect-src` is open. Scripts come only from this origin, with
 * WebAssembly for the highlighter and the Markdown renderer.
 *
 * @see https://developer.mozilla.org/en-US/docs/Web/HTTP/CSP
 */
const SHELL_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  "connect-src 'self' https:",
  "worker-src 'self' blob:",
  "frame-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')

const text = (message: string, status: number): Response =>
  new Response(`${message}\n`, {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
    },
  })

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url)
    const browse =
      url.pathname === '/_fp/browse' || url.pathname.startsWith('/_fp/browse/')
    if (url.pathname.startsWith('/_fp/') && !browse)
      return text('Not found', 404)
    // A stored site that registers a service worker of its own would replace the gateway on this origin.
    // The browser fetches a worker script past the gateway, so the refusal has to come from here.
    if (request.headers.get('service-worker') === 'script')
      return text('A stored site cannot register a service worker here', 404)
    const site = parseSiteHost(url.host)
    if (site == null) {
      const named = /^\/ipns\/([^/]+)(\/.*)?$/.exec(url.pathname)
      if (named != null) {
        const domain = (named[1] ?? '').toLowerCase()
        if (!/^[a-z0-9_-]+(\.[a-z0-9_-]+)+$/.test(domain))
          return text(
            'Only DNSLink names are served under /ipns/, not IPNS keys',
            400
          )
        if (dnslinkLabel(domain) == null)
          return text(
            'The name is too long for a subdomain (63 characters)',
            400
          )
        const rest = `${named[2] ?? '/'}${url.search}`
        return Response.redirect(
          dnslinkUrl(domain, url.host, url.protocol, rest),
          301
        )
      }
      const match = /^\/ipfs\/([^/]+)(\/.*)?$/.exec(url.pathname)
      if (match != null) {
        const cid = parseCid(match[1] ?? '')
        if (cid == null) return text('The path names no valid CID', 400)
        if (cidLabel(cid) == null)
          return text(
            'The CID is too long for a subdomain (63 characters)',
            400
          )
        const rest = `${match[2] ?? '/'}${url.search}`
        return Response.redirect(
          contentUrl(cid, url.host, url.protocol, rest),
          301
        )
      }
    }
    if (request.method !== 'GET' && request.method !== 'HEAD')
      return text('Method not allowed', 405)
    const shell = await env.ASSETS.fetch(new URL('/', url))
    if (!shell.ok)
      return text('The app shell is missing from this deployment', 500)
    const headers = new Headers(SHELL_HEADERS)
    // Vite's development client needs inline scripts and a WebSocket, so the policy applies to deployments only.
    if (!url.hostname.endsWith('localhost'))
      headers.set('content-security-policy', SHELL_CSP)
    // A tab's first visit to a root looks up its providers at once. The browser starts both lookups
    // when the headers arrive, and the shell's script finds them answered or under way. The service
    // worker's own copy of the shell has another destination, so later visits preload nothing.
    if (
      site?.kind === 'cid' &&
      request.headers.get('sec-fetch-dest') === 'document'
    )
      for (const router of ROUTERS)
        headers.append(
          'link',
          `<${providersUrl(router, site.cid)}>; rel=preload; as=fetch; crossorigin`
        )
    return new Response(request.method === 'HEAD' ? null : shell.body, {
      headers,
    })
  },
} satisfies ExportedHandler<Env>
