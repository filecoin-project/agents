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
 * - `filecoin.page/piece/{pieceCid}` redirects to the piece's own host,
 *   `p{digest}.filecoin.page`. So does `/ipfs/` with a PieceCID v2.
 * - A path under `/_fp/` that reached the Worker is an asset that does not
 *   exist, and gets a 404. A shell with a 200 in its place could be cached as
 *   that asset. Two paths are exceptions and get the shell: `/_fp/browse/`,
 *   the file browser's own address, and `/_fp/share`, where a share link opens.
 * - Every other path, on every host, gets the shell. On a first visit the
 *   shell installs the service worker, which then answers the path. A
 *   navigation to a root CID's host also gets `Link` headers that preload
 *   the provider lookups.
 *
 * @see https://developers.cloudflare.com/workers/static-assets/routing/worker-script/
 * @module
 */

import { isDomain } from '../src/ipfs/dnslink.ts'
import { providersUrl } from '../src/ipfs/routing.ts'
import {
  cidLabel,
  contentUrl,
  dnslinkLabel,
  dnslinkUrl,
  parseCid,
  parseSiteHost,
  pathSegments,
} from '../src/shared/address.ts'
import { APEX_HOST, ROUTERS } from '../src/shared/config.ts'
import {
  BAD_CID_ADDRESS_MESSAGE,
  BAD_PIECE_ADDRESS_MESSAGE,
  isLegacyPiece,
  LARGE_PIECE_ADDRESS_MESSAGE,
  LEGACY_PIECE_MESSAGE,
  parsePiece,
  pieceLabel,
  pieceUrl,
} from '../src/shared/piece.ts'

/** The headers of every shell response. */
const SHELL_HEADERS: Record<string, string> = {
  'content-type': 'text/html; charset=utf-8',
  // The service worker keeps a copy in memory and checks it against the server, so the shell is never stale for long.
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
  // A build for local tests fetches from providers on plain http.
  `connect-src 'self' https:${import.meta.env.VITE_ALLOW_HTTP === 'true' ? ' http:' : ''}`,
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

/**
 * Whether an `Accept` header asks for HTML. `text/html;q=0` refuses it.
 *
 * @param accept - The header's value, or `null` when the request has none.
 */
function acceptsHtml(accept: string | null): boolean {
  return (accept ?? '').split(',').some((range) => {
    const [type = '', ...params] = range.split(';').map((part) => part.trim())
    if (type.toLowerCase() !== 'text/html') return false
    const q = params.find((param) => /^q=/i.test(param))
    return q == null || Number(q.slice(2)) > 0
  })
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url)
    const browse =
      url.pathname === '/_fp/browse' || url.pathname.startsWith('/_fp/browse/')
    // The reserved prefix in any spelling, such as `/%5Ffp/` or `//_fp/`. Only the viewer's
    // pages and the entry of a share link get the shell.
    let first: string | undefined
    try {
      first = pathSegments(url.pathname)[0]
    } catch {
      // A path whose `..` climbs above the root names nothing.
      return text('Bad path', 400)
    }
    if (first === '_fp' && !browse && url.pathname !== '/_fp/share')
      return text('Not found', 404)
    // A stored site that registers a service worker of its own would replace the gateway on this origin.
    // The browser fetches a worker script past the gateway, so the refusal has to come from here.
    if (request.headers.get('service-worker') === 'script')
      return text('A stored site cannot register a service worker here', 404)
    const site = parseSiteHost(url.host)
    /** What is wrong with a piece address. A tab gets the shell, which shows it as the app's error screen. */
    let refused: string | undefined
    if (site == null) {
      // A plain label under the apex, such as `www`, is no site. Its links would name
      // `{cid}.www.filecoin.page`, two levels down, which the certificate does not cover.
      // Only the apex itself is matched: an address such as `127.0.0.1`, or a preview
      // host on another domain, has dots too and is served as it is.
      const parent = url.host.slice(url.host.indexOf('.') + 1)
      if (parent === APEX_HOST && url.host !== APEX_HOST)
        return Response.redirect(
          `${url.protocol}//${parent}${url.pathname}${url.search}`,
          301
        )
      const named = /^\/ipns\/([^/]+)(\/.*)?$/.exec(url.pathname)
      if (named != null) {
        const domain = (named[1] ?? '').toLowerCase()
        if (!isDomain(domain))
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
      const match = /^\/(ipfs|piece)\/([^/]+)(\/.*)?$/.exec(url.pathname)
      if (match != null) {
        const cid = parseCid(match[2] ?? '')
        const rest = `${match[3] ?? '/'}${url.search}`
        if (cid == null) {
          refused =
            match[1] === 'piece'
              ? BAD_PIECE_ADDRESS_MESSAGE
              : BAD_CID_ADDRESS_MESSAGE
        } else if (isLegacyPiece(cid)) refused = LEGACY_PIECE_MESSAGE
        else if (parsePiece(cid) != null) {
          if (pieceLabel(cid) != null)
            return Response.redirect(
              pieceUrl(cid, url.host, url.protocol, rest),
              301
            )
          refused = LARGE_PIECE_ADDRESS_MESSAGE
        } else if (match[1] === 'piece') refused = BAD_PIECE_ADDRESS_MESSAGE
        else {
          if (cidLabel(cid) == null)
            return text(
              'The CID is too long for a subdomain (63 characters)',
              400
            )
          return Response.redirect(
            contentUrl(cid, url.host, url.protocol, rest),
            301
          )
        }
        // Only a tab can show the app's error screen. Any other client gets the reason as text.
        if (!acceptsHtml(request.headers.get('accept')))
          return text(refused, 400)
      }
    }
    if (request.method !== 'GET' && request.method !== 'HEAD')
      return text('Method not allowed', 405)
    const shell = await env.ASSETS.fetch(new URL('/', url))
    if (!shell.ok)
      return text('The app shell is missing from this deployment', 500)
    const headers = new Headers(SHELL_HEADERS)
    // Vite's development client needs inline scripts and a WebSocket, so the policy applies to every
    // build and not to `vite dev`. A build served on localhost gets it too, so the browser tests run under it.
    // The apex, where a wallet signs, can't be framed: a page around it could disguise the click that starts the signature.
    if (!import.meta.env.DEV)
      headers.set(
        'content-security-policy',
        site == null ? `${SHELL_CSP}; frame-ancestors 'none'` : SHELL_CSP
      )
    // A tab's first visit to a root looks up its providers at once. The browser starts both lookups
    // when the headers arrive, and the shell's script finds them answered or under way. The service
    // worker's own copy of the shell has another destination, so later visits preload nothing.
    // The preloads depend on this header, so a cache must not give one destination's answer to another.
    headers.append('vary', 'Sec-Fetch-Dest')
    // The apex is where a wallet signs for a group key. A page on a content origin that opened
    // it as a popup keeps no handle on it, so a stored site's script can't reach into the apex.
    if (site == null) headers.set('cross-origin-opener-policy', 'same-origin')
    if (
      site?.kind === 'cid' &&
      request.headers.get('sec-fetch-dest') === 'document'
    )
      for (const router of ROUTERS)
        headers.append(
          'link',
          `<${providersUrl(router, site.cid)}>; rel=preload; as=fetch; crossorigin`
        )
    if (request.method === 'HEAD') {
      await shell.body?.cancel()
      return new Response(null, {
        status: refused == null ? 200 : 400,
        headers,
      })
    }
    return new Response(shell.body, {
      status: refused == null ? 200 : 400,
      headers,
    })
  },
} satisfies ExportedHandler<Env>
