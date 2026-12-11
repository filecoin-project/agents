/**
 * How filecoin.page addresses content: one origin per root CID,
 * `https://{cid}.filecoin.page/{path}`, so every site and every share is
 * isolated from the others by the browser's same-origin policy. A DNSLink
 * name and a piece each get an origin of their own in the same way.
 *
 * @see https://specs.ipfs.tech/http-gateways/subdomain-gateway/
 * @module
 */

import {
  type Cid,
  parseCid as parseUnixfsCid,
  toCidV1,
} from '@filecoin-project/unixfs/cid'
import { isDomain } from '../ipfs/dnslink.ts'
import {
  BAD_CID_ADDRESS_MESSAGE,
  BAD_PIECE_ADDRESS_MESSAGE,
  isLegacyPiece,
  LARGE_PIECE_ADDRESS_MESSAGE,
  LEGACY_PIECE_MESSAGE,
  PROVIDER_ID,
  parsePiece,
  parsePieceLabel,
  pieceLabel,
  pieceUrl,
} from './piece.ts'

export { PathError, pathSegments } from './path.ts'

/** Every path the app keeps for itself on a content origin starts with this. */
export const RESERVED_PREFIX = '/_fp/'

/** The help page, on the apex only. On a content origin the path belongs to the stored content. */
export const HELP_PATH = '/help'

/**
 * Where an owner opens an encrypted upload with a wallet, on the apex only:
 * `/unlock/{cid}`. A stored site's script can't run on the apex, so only
 * the app asks the wallet for a signature there.
 */
export const UNLOCK_PATH = '/unlock'

/** The most characters of one DNS label. */
const MAX_LABEL = 63

/** A content origin: the root CID in its first DNS label, and the gateway's own host. */
interface ContentHost {
  /** The root CID. */
  cid: Cid
  /** The rest of the host, such as `filecoin.page` or `localhost:5173`. */
  base: string
}

/**
 * Parse text as a CID, or return `undefined`. It reads CIDv0 and CIDv1 in
 * base32, base36, and base58btc.
 *
 * @param text - The text to parse.
 */
export function parseCid(text: string): Cid | undefined {
  try {
    return parseUnixfsCid(text)
  } catch {
    return undefined
  }
}

/**
 * The DNS label of a CID: CIDv1 in lowercase base32. Returns `undefined` for
 * a CID whose label is over 63 characters, such as one with a sha2-512 hash.
 *
 * @param cid - The root CID.
 */
export function cidLabel(cid: Cid): string | undefined {
  const label = toCidV1(cid).toString()
  return label.length <= MAX_LABEL ? label : undefined
}

/**
 * Read the root CID from a host such as `bafy….filecoin.page`. Returns
 * `undefined` for the apex and for any host whose first label is not a CID.
 * The label is a CIDv1 in base32, as {@link cidLabel} writes it, or in
 * base36. A short CID is one too, such as an identity CID of a few bytes.
 *
 * @see https://specs.ipfs.tech/http-gateways/subdomain-gateway/#host-request-header
 *
 * @param host - `URL.host`, with its port when it has one.
 */
export function parseContentHost(host: string): ContentHost | undefined {
  const dot = host.indexOf('.')
  if (dot < 1) return undefined
  const label = host.slice(0, dot).toLowerCase()
  // `b` is the multibase prefix of base32 and `k` of base36.
  if (!/^[bk][a-z0-9]+$/.test(label)) return undefined
  const cid = parseCid(label)
  return cid == null || cid.version !== 1
    ? undefined
    : { cid, base: host.slice(dot + 1) }
}

/** What a host of the gateway serves: a root CID, the content a DNSLink name points at, or a piece. */
export type Site =
  | { kind: 'cid'; cid: Cid; base: string }
  | { kind: 'dnslink'; domain: string; base: string }
  | { kind: 'piece'; piece: Cid; base: string }

/**
 * The DNS label of a DNSLink name: each `-` doubled, then each `.` turned
 * into `-`, so `docs.ipfs.tech` is `docs-ipfs-tech`. One label keeps the
 * host inside the wildcard certificate. Returns `undefined` when the label
 * is over 63 characters.
 *
 * @see https://specs.ipfs.tech/http-gateways/subdomain-gateway/#host-request-header
 *
 * @param domain - The DNSLink name.
 */
export function dnslinkLabel(domain: string): string | undefined {
  const label = domain.toLowerCase().replaceAll('-', '--').replaceAll('.', '-')
  return label.length <= MAX_LABEL ? label : undefined
}

/**
 * The DNSLink name of an inlined label, or `undefined` when the label does
 * not hold a name with at least two labels.
 *
 * @param label - The first label of a host.
 */
export function dnslinkDomain(label: string): string | undefined {
  if (!/^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?$/.test(label)) return undefined
  const domain = label.replace(/--|-/g, (match) => (match === '--' ? '-' : '.'))
  // An odd run of hyphens decodes to a label that starts or ends with one, which no DNS name has.
  return isDomain(domain) ? domain : undefined
}

/**
 * Read what a host serves. A first label that is a CID is a root CID. One
 * that starts with `p` and decodes to a piece digest is a piece. Any other
 * first label with a single `-` in it is an inlined DNSLink name. The apex,
 * and a plain label such as `www`, serve nothing and return `undefined`.
 *
 * @param host - `URL.host`, with its port when it has one.
 */
export function parseSiteHost(host: string): Site | undefined {
  const content = parseContentHost(host)
  if (content != null) return { kind: 'cid', ...content }
  const dot = host.indexOf('.')
  if (dot === -1) return undefined
  const label = host.slice(0, dot).toLowerCase()
  const piece = parsePieceLabel(label)
  if (piece != null) return { kind: 'piece', piece, base: host.slice(dot + 1) }
  const domain = dnslinkDomain(label)
  return domain == null
    ? undefined
    : { kind: 'dnslink', domain, base: host.slice(dot + 1) }
}

/**
 * The URL of a path under a DNSLink name.
 *
 * @param domain - The DNSLink name.
 * @param base - The gateway's host, such as `filecoin.page`.
 * @param protocol - `https:` or `http:`.
 * @param rest - The path, query, and fragment, starting with `/`.
 * @throws {RangeError} When the name does not fit in a DNS label.
 */
export function dnslinkUrl(
  domain: string,
  base: string,
  protocol: string,
  rest = '/'
): string {
  const label = dnslinkLabel(domain)
  if (label == null)
    throw new RangeError('The name is too long for a subdomain (63 characters)')
  return `${protocol}//${label}.${base}${rest}`
}

/**
 * The URL of a path under a root CID.
 *
 * @param cid - The root CID.
 * @param base - The gateway's host, such as `filecoin.page`.
 * @param protocol - `https:` or `http:`.
 * @param rest - The path, query, and fragment, starting with `/`.
 * @throws {RangeError} When the CID does not fit in a DNS label.
 */
export function contentUrl(
  cid: Cid,
  base: string,
  protocol: string,
  rest = '/'
): string {
  const label = cidLabel(cid)
  if (label == null)
    throw new RangeError('The CID is too long for a subdomain (63 characters)')
  return `${protocol}//${label}.${base}${rest}`
}

/**
 * The URL of a path on the origin of a CID: a piece's origin for a PieceCID
 * v2, and a root's origin for any other CID.
 *
 * @param cid - The CID.
 * @param base - The gateway's host, such as `filecoin.page`.
 * @param protocol - `https:` or `http:`.
 * @param rest - The path, query, and fragment, starting with `/`.
 * @throws {RangeError} When the CID does not fit in a DNS label.
 */
export function originUrl(
  cid: Cid,
  base: string,
  protocol: string,
  rest = '/'
): string {
  return parsePiece(cid) == null
    ? contentUrl(cid, base, protocol, rest)
    : pieceUrl(cid, base, protocol, rest)
}

/** What a user typed or pasted into the address box. */
export type AddressInput =
  | { kind: 'content'; cid: Cid; rest: string }
  | { kind: 'share'; cid: Cid; fragment: string }
  | { kind: 'dnslink'; domain: string; rest: string }
  | { kind: 'piece'; cid: Cid; rest: string }
  /** A PieceCID v1, which the gateway cannot check and so does not open. */
  | { kind: 'legacy-piece' }

/** A CID read from an address: a piece, a legacy piece, or stored content. */
function cidInput(cid: Cid, rest: string): AddressInput {
  if (parsePiece(cid) != null) return { kind: 'piece', cid, rest }
  if (isLegacyPiece(cid)) return { kind: 'legacy-piece' }
  return { kind: 'content', cid, rest }
}

/** The outcome of resolving a path-form address (`/ipfs/…`, `/ipns/…`, or `/piece/…`). */
export type PathResolution =
  | { kind: 'redirect'; url: string }
  | {
      kind: 'error'
      code:
        | 'legacy-piece'
        | 'bad-piece-address'
        | 'bad-cid-address'
        | 'bad-address'
      message: string
      /** Whether a browser tab should show this in the app's error screen rather than plain text. */
      screen: boolean
    }

const pathError = (
  code: Extract<PathResolution, { kind: 'error' }>['code'],
  message: string,
  screen = true
): PathResolution => ({ kind: 'error', code, message, screen })

/**
 * Resolve a path-form address (`/ipfs/{cid}`, `/ipns/{domain}`, or
 * `/piece/{pieceCid}`) to its origin redirect or the error that refuses it.
 * Returns `undefined` when `pathname` is not one of those routes.
 *
 * @param pathname - `URL.pathname`.
 * @param search - `URL.search` (including `?`, or `''`).
 * @param host - This gateway's apex host.
 * @param protocol - `https:` or `http:`.
 * @param hash - Optional `URL.hash` (kept by client-side redirects).
 */
export function resolvePathAddress(
  pathname: string,
  search: string,
  host: string,
  protocol: string,
  hash = ''
): PathResolution | undefined {
  const match = /^\/(ipfs|ipns|piece)\/([^/]+)(\/.*)?$/.exec(pathname)
  if (match == null) return undefined
  const [, namespace, target = '', path = '/'] = match
  const rest = `${path}${search}${hash}`
  if (namespace === 'ipns') {
    const domain = target.toLowerCase()
    if (!isDomain(domain))
      return pathError(
        'bad-address',
        'Only DNSLink names are served under /ipns/, not IPNS keys',
        false
      )
    if (dnslinkLabel(domain) == null)
      return pathError(
        'bad-address',
        'The name is too long for a subdomain (63 characters)',
        false
      )
    return { kind: 'redirect', url: dnslinkUrl(domain, host, protocol, rest) }
  }
  const cid = parseCid(target)
  if (cid == null)
    return namespace === 'piece'
      ? pathError('bad-piece-address', BAD_PIECE_ADDRESS_MESSAGE)
      : pathError('bad-cid-address', BAD_CID_ADDRESS_MESSAGE)
  if (isLegacyPiece(cid)) return pathError('legacy-piece', LEGACY_PIECE_MESSAGE)
  if (parsePiece(cid) != null)
    return pieceLabel(cid) == null
      ? pathError('bad-piece-address', LARGE_PIECE_ADDRESS_MESSAGE)
      : { kind: 'redirect', url: pieceUrl(cid, host, protocol, rest) }
  if (namespace === 'piece')
    return pathError('bad-piece-address', BAD_PIECE_ADDRESS_MESSAGE)
  if (cidLabel(cid) == null)
    return pathError(
      'bad-address',
      'The CID is too long for a subdomain (63 characters)',
      false
    )
  return { kind: 'redirect', url: contentUrl(cid, host, protocol, rest) }
}

/** Ensure a trailing path/query/hash string begins with `/`. */
const withSlash = (rest: string | undefined): string =>
  rest == null || rest === '' ? '/' : rest.startsWith('/') ? rest : `/${rest}`

/**
 * Parse an `ipfs`, `ipns`, `piece`, `public`, or `get` route from either a
 * full URL or a bare path/URI. Returns `'fallthrough'` when a piece-like path
 * does not name a piece and the caller should keep checking other forms.
 */
function parseRoute(
  route: string,
  target: string,
  tail: string,
  url: URL | undefined,
  base: string | undefined
): AddressInput | 'fallthrough' | undefined {
  if (route === 'ipfs') {
    const cid = parseCid(target)
    return cid == null ? undefined : cidInput(cid, withSlash(tail))
  }
  if (route === 'ipns') {
    const domain = target.toLowerCase()
    return isDomain(domain)
      ? { kind: 'dnslink', domain, rest: withSlash(tail) }
      : undefined
  }
  const host = url?.host.toLowerCase()
  const cid = parseCid(target)
  // This gateway's own `/piece/` link keeps its path and hints as a visit to it does.
  const own =
    route === 'piece' && (host == null || host === base?.toLowerCase())
  if (own && (cid != null || host != null)) {
    // Anything but a piece under this gateway's `/piece/` is no address, as on the gateway itself.
    if (cid == null) return undefined
    const parsed = cidInput(cid, withSlash(tail))
    return parsed.kind === 'content' ? undefined : parsed
  }
  if (cid == null || !/^(?:\?[^#]*)?$/.test(tail)) return 'fallthrough'
  if (isLegacyPiece(cid)) return { kind: 'legacy-piece' }
  if (parsePiece(cid) == null) return 'fallthrough'
  const given = new URLSearchParams(tail)
  const query = new URLSearchParams()
  const network = given.get('network')
  if (network != null) query.set('network', network)
  if (route === 'get') {
    // The API's route names a provider by its number, for a piece that is not indexed yet.
    const id = given.get('provider')
    if (id != null && PROVIDER_ID.test(id)) query.set('provider', id)
  } else if (url != null) {
    // A provider's own route names that provider.
    query.set('provider', url.origin.toLowerCase())
  }
  const search = query.toString()
  return { kind: 'piece', cid, rest: search === '' ? '/' : `/?${search}` }
}

/**
 * Read what a user pasted: a CID, an `ipfs://` URI, a gateway URL in path or
 * subdomain form, a share link (`…#v1/{cid}&d=…`), or a DNSLink name as
 * `docs.ipfs.tech`, `ipns://docs.ipfs.tech`, `/ipns/docs.ipfs.tech`, or the
 * site's own URL. The path, query, and fragment after the CID or the name
 * are kept.
 *
 * A PieceCID v2 is read as a piece, bare or in a URL that ends with
 * `/piece/{cid}`, `/public/{cid}`, or `/get/{cid}`. A storage provider's URL
 * names that provider as a place to ask, in `?provider=`. The Filecoin API's
 * URL keeps the provider number it names, and this gateway's own
 * `/piece/{cid}` link keeps its path and query.
 *
 * @param text - The pasted text.
 * @param base - This gateway's host, such as `filecoin.page`. A URL of one of its DNSLink hosts is then read as the name it serves.
 */
export function parseAddressInput(
  text: string,
  base?: string
): AddressInput | undefined {
  const input = text.trim()
  const hash = input.indexOf('#v1/')
  if (hash !== -1) {
    const fragment = input.slice(hash + 1)
    const cid = parseCid(fragment.slice(3).split('&')[0] ?? '')
    return cid == null ? undefined : { kind: 'share', cid, fragment }
  }
  if (/^https?:\/\//i.test(input)) {
    let url: URL
    try {
      url = new URL(input)
    } catch {
      return undefined
    }
    const route = /^\/(ipfs|ipns|piece|public|get)\/([^/]+)(\/.*)?$/i.exec(
      url.pathname
    )
    if (route != null) {
      const tail = `${route[3] ?? ''}${url.search}${url.hash}`
      const parsed = parseRoute(
        (route[1] ?? '').toLowerCase(),
        route[2] ?? '',
        tail,
        url,
        base
      )
      if (parsed !== 'fallthrough') return parsed
    }
    const rest = withSlash(`${url.pathname}${url.search}${url.hash}`)
    const host = url.host.toLowerCase()
    const content = parseContentHost(host)
    if (content != null) return cidInput(content.cid, rest)
    const baseLower = base?.toLowerCase()
    if (baseLower != null && host.endsWith(`.${baseLower}`)) {
      const site = parseSiteHost(host)
      if (site?.kind === 'piece' && site.base === baseLower)
        return { kind: 'piece', cid: site.piece, rest }
      if (site?.kind === 'dnslink' && site.base === baseLower)
        return { kind: 'dnslink', domain: site.domain, rest }
    }
    const domain = url.hostname.toLowerCase()
    return isDomain(domain) ? { kind: 'dnslink', domain, rest } : undefined
  }
  const route =
    /^(?:(ipfs|ipns):\/\/|\/(ipfs|ipns|piece|public|get)\/)([^/?#]+)([/?#].*)?$/i.exec(
      input
    )
  if (route != null) {
    const parsed = parseRoute(
      (route[1] ?? route[2] ?? '').toLowerCase(),
      route[3] ?? '',
      route[4] ?? '',
      undefined,
      base
    )
    if (parsed !== 'fallthrough') return parsed
  }
  // A CID of any length: an identity CID is short. A word that is no CID falls through to the names.
  const bare = /^([A-Za-z0-9]+)([/?#].*)?$/.exec(input)
  if (bare != null) {
    const cid = parseCid(bare[1] ?? '')
    if (cid != null) return cidInput(cid, withSlash(bare[2]))
  }
  const name = /^([a-z0-9_-]+(?:\.[a-z0-9_-]+)+)(?::\d+)?([/?#].*)?$/i.exec(
    input
  )
  if (name == null) return undefined
  const domain = (name[1] ?? '').toLowerCase()
  return isDomain(domain)
    ? { kind: 'dnslink', domain, rest: withSlash(name[2]) }
    : undefined
}

/**
 * Join decoded segments into a URL path, with a leading slash.
 *
 * @param segments - The decoded segments.
 */
export function encodePath(segments: readonly string[]): string {
  return `/${segments.map(encodeURIComponent).join('/')}`
}

/**
 * Whether a URL asks for a file as a download: `?filename=` with any value,
 * or `?download` with any value but `false`. The service worker then sends
 * the bytes with `Content-Disposition: attachment`, also for a tab
 * navigation, which would otherwise get a viewer.
 *
 * @see https://specs.ipfs.tech/http-gateways/path-gateway/#download-request-query-parameter
 *
 * @param url - The request's URL.
 */
export function asksDownload(url: URL): boolean {
  if (url.searchParams.has('filename')) return true
  const download = url.searchParams.get('download')
  return download != null && download !== 'false'
}
