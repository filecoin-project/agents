/**
 * How filecoin.page addresses content: one origin per root CID,
 * `https://{cid}.filecoin.page/{path}`, so every site and every share is
 * isolated from the others by the browser's same-origin policy.
 *
 * @see https://specs.ipfs.tech/http-gateways/subdomain-gateway/
 * @module
 */

import { CID } from 'multiformats/cid'

/** Every path the app keeps for itself on a content origin starts with this. */
export const RESERVED_PREFIX = '/_fp/'

/** The most characters of one DNS label. */
const MAX_LABEL = 63

/** A content origin: the root CID in its first DNS label, and the gateway's own host. */
export interface ContentHost {
  /** The root CID. */
  cid: CID
  /** The rest of the host, such as `filecoin.page` or `localhost:5173`. */
  base: string
}

/**
 * Parse text as a CID, or return `undefined`. It reads CIDv0 and CIDv1 in
 * base32, base36, and base58btc.
 *
 * @param text - The text to parse.
 */
export function parseCid(text: string): CID | undefined {
  try {
    return CID.parse(text)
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
export function cidLabel(cid: CID): string | undefined {
  const label = cid.toV1().toString()
  return label.length <= MAX_LABEL ? label : undefined
}

/**
 * Read the root CID from a host such as `bafy….filecoin.page`. Returns
 * `undefined` for the apex and for any host whose first label is not a CID.
 *
 * @param host - `URL.host`, with its port when it has one.
 */
export function parseContentHost(host: string): ContentHost | undefined {
  const dot = host.indexOf('.')
  if (dot < 20) return undefined
  const label = host.slice(0, dot).toLowerCase()
  if (!label.startsWith('b')) return undefined
  const cid = parseCid(label)
  return cid == null ? undefined : { cid, base: host.slice(dot + 1) }
}

/** What a host of the gateway serves: a root CID, or the content a DNSLink name points at. */
export type Site =
  | { kind: 'cid'; cid: CID; base: string }
  | { kind: 'dnslink'; domain: string; base: string }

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
  return domain.includes('.') && !domain.includes('..') ? domain : undefined
}

/**
 * Read what a host serves. A first label that is a CID is a root CID. Any
 * other first label with a single `-` in it is an inlined DNSLink name. The
 * apex, and a plain label such as `www`, serve nothing and return
 * `undefined`.
 *
 * @param host - `URL.host`, with its port when it has one.
 */
export function parseSiteHost(host: string): Site | undefined {
  const content = parseContentHost(host)
  if (content != null) return { kind: 'cid', ...content }
  const dot = host.indexOf('.')
  if (dot === -1) return undefined
  const domain = dnslinkDomain(host.slice(0, dot).toLowerCase())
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
  cid: CID,
  base: string,
  protocol: string,
  rest = '/'
): string {
  const label = cidLabel(cid)
  if (label == null)
    throw new RangeError('The CID is too long for a subdomain (63 characters)')
  return `${protocol}//${label}.${base}${rest}`
}

/** What a user typed or pasted into the address box. */
export type AddressInput =
  | { kind: 'content'; cid: CID; rest: string }
  | { kind: 'share'; cid: CID; fragment: string }
  | { kind: 'dnslink'; domain: string; rest: string }

/**
 * Read what a user pasted: a CID, an `ipfs://` URI, a gateway URL in path or
 * subdomain form, a share link (`…#v1/{cid}&d=…`), or a DNSLink name as
 * `docs.ipfs.tech`, `ipns://docs.ipfs.tech`, `/ipns/docs.ipfs.tech`, or the
 * site's own URL. The path, query, and fragment after the CID or the name
 * are kept.
 *
 * @param text - The pasted text.
 */
export function parseAddressInput(text: string): AddressInput | undefined {
  const input = text.trim()
  const hash = input.indexOf('#v1/')
  if (hash !== -1) {
    const fragment = input.slice(hash + 1)
    const cid = parseCid(fragment.slice(3).split('&')[0] ?? '')
    return cid == null ? undefined : { kind: 'share', cid, fragment }
  }
  const withSlash = (rest: string | undefined): string =>
    rest == null ? '/' : rest.startsWith('/') ? rest : `/${rest}`
  const bare = /^([A-Za-z0-9]{20,})([/?#].*)?$/.exec(input)
  const uri = /^ipfs:\/\/([^/?#]+)([/?#].*)?$/i.exec(input)
  const path = /^(?:https?:\/\/[^/]+)?\/ipfs\/([^/?#]+)([/?#].*)?$/i.exec(input)
  const sub = /^https?:\/\/([a-z0-9]{20,})\.[^/]+?([/?#].*)?$/i.exec(input)
  const match = bare ?? uri ?? path ?? sub
  if (match != null) {
    const cid = parseCid(
      sub === match ? (match[1] ?? '').toLowerCase() : (match[1] ?? '')
    )
    if (cid != null) return { kind: 'content', cid, rest: withSlash(match[2]) }
    // A long first label that is no CID can still be a site's own host.
    if (sub !== match) return undefined
  }
  const name =
    /^ipns:\/\/([^/?#]+)([/?#].*)?$/i.exec(input) ??
    /^(?:https?:\/\/[^/]+)?\/ipns\/([^/?#]+)([/?#].*)?$/i.exec(input) ??
    /^(?:https?:\/\/)?([a-z0-9_-]+(?:\.[a-z0-9_-]+)+)(?::\d+)?([/?#].*)?$/i.exec(
      input
    )
  if (name == null) return undefined
  const domain = (name[1] ?? '').toLowerCase()
  if (!/^[a-z0-9_-]+(\.[a-z0-9_-]+)+$/.test(domain)) return undefined
  return { kind: 'dnslink', domain, rest: withSlash(name[2]) }
}

/**
 * Split a URL path into decoded segments, dropping empty ones. A segment
 * that is not valid percent-encoding is kept as it is written.
 *
 * @param pathname - `URL.pathname`.
 */
export function pathSegments(pathname: string): string[] {
  return pathname
    .split('/')
    .filter((segment) => segment !== '')
    .map((segment) => {
      try {
        return decodeURIComponent(segment)
      } catch {
        return segment
      }
    })
}

/**
 * Join decoded segments into a URL path, with a leading slash.
 *
 * @param segments - The decoded segments.
 */
export function encodePath(segments: readonly string[]): string {
  return `/${segments.map(encodeURIComponent).join('/')}`
}
