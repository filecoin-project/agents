/**
 * DNSLink: a DNS name that points at content. The TXT record of
 * `_dnslink.{domain}` holds `dnslink=/ipfs/{cid}/{path}`, and the owner of
 * the name moves it to publish a new version.
 *
 * A browser cannot ask DNS for a TXT record, so the lookup goes to
 * DNS-over-HTTPS resolvers, all at once, and the first answer wins. The
 * record is the one part of a load that is not verified: a resolver that
 * lies can point a name at other content. Blocks under the CID it returns
 * are still checked.
 *
 * IPNS names (`/ipns/{key}`) are not resolved.
 *
 * @see https://dnslink.dev/
 * @see https://specs.ipfs.tech/http-gateways/dnslink-gateway/
 * @see https://developers.cloudflare.com/1.1.1.1/encryption/dns-over-https/make-api-requests/dns-json/
 * @module
 */

import { CID } from 'multiformats/cid'
import { RetrievalError } from './errors.ts'

/** The DNS record type of TXT. */
const TXT = 16

/** The most `dnslink=/ipns/{domain}` hops followed from one name. */
const MAX_HOPS = 4

/** Milliseconds one resolver may take. */
export const RESOLVER_TIMEOUT_MS = 5000

/** Seconds a record is fresh, at least and at most, whatever its TTL says. */
const MIN_TTL = 60
const MAX_TTL = 3600

/** What a DNSLink name points at. */
export interface DnsLink {
  /** The root CID. */
  cid: CID
  /** The path under the CID that is the site's root, as decoded segments. */
  path: string[]
  /** Seconds the answer stays fresh. */
  ttl: number
}

/** The options of {@link resolveDnsLink}. */
export interface DnsLinkOptions {
  /** DNS-over-HTTPS endpoints that speak the JSON API. */
  resolvers: readonly string[]
  /** The fetch to use. Tests pass their own. */
  fetch?: typeof globalThis.fetch
  /** Stops the lookup. */
  signal?: AbortSignal
}

/** The JSON answer of a DNS-over-HTTPS resolver. */
interface DnsAnswer {
  Status?: number
  Answer?: { type?: number; TTL?: number; data?: string }[]
}

/**
 * Whether text is a DNS name with at least two labels, such as
 * `docs.ipfs.tech`.
 *
 * @param text - The text to check.
 */
export function isDomain(text: string): boolean {
  if (text.length > 253 || !text.includes('.')) return false
  return text
    .split('.')
    .every((label) => /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/i.test(label))
}

/**
 * The text of a TXT record as a resolver writes it: one or more quoted
 * strings, which DNS joins without a separator.
 *
 * @param data - The `data` field of an answer.
 */
export function txtValue(data: string): string {
  const parts = [...data.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) =>
    (match[1] ?? '').replace(/\\(.)/g, '$1')
  )
  return parts.length === 0 ? data : parts.join('')
}

/** Ask one resolver for the `dnslink=` values of a name. An empty list means the name has none. */
async function ask(
  resolver: string,
  domain: string,
  options: DnsLinkOptions
): Promise<{ values: string[]; ttl: number }> {
  const timeout = AbortSignal.timeout(RESOLVER_TIMEOUT_MS)
  const signal =
    options.signal == null
      ? timeout
      : AbortSignal.any([options.signal, timeout])
  const url = `${resolver}?name=${encodeURIComponent(`_dnslink.${domain}`)}&type=TXT`
  const response = await (options.fetch ?? fetch)(url, {
    headers: { accept: 'application/dns-json' },
    signal,
  })
  if (!response.ok) throw new Error(`Resolver answered ${response.status}`)
  const body = (await response.json()) as DnsAnswer
  // 0 is an answer and 3 is "no such name". Any other status is the resolver failing.
  if (body.Status !== 0 && body.Status !== 3)
    throw new Error(`DNS status ${body.Status}`)
  const records = (body.Answer ?? []).filter((record) => record.type === TXT)
  const values = records
    .map((record) => txtValue(record.data ?? ''))
    .filter((value) => value.startsWith('dnslink='))
    .map((value) => value.slice('dnslink='.length))
  const ttl = Math.min(
    ...records.map((record) => record.TTL ?? MIN_TTL),
    MAX_TTL
  )
  return { values, ttl: Math.max(ttl, MIN_TTL) }
}

/**
 * Resolve a DNSLink name to a CID and a path. A record that points at
 * another DNSLink name is followed.
 *
 * @param domain - The DNS name, such as `docs.ipfs.tech`.
 * @param options - The resolvers to ask.
 * @throws {RetrievalError} `no-dnslink` when the name has no DNSLink record,
 *   `unsupported` when it points at an IPNS key, and `unavailable` when no
 *   resolver answered.
 */
export async function resolveDnsLink(
  domain: string,
  options: DnsLinkOptions
): Promise<DnsLink> {
  let name = domain.toLowerCase()
  let ttl = MAX_TTL
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    if (!isDomain(name))
      throw new RetrievalError('no-dnslink', `${name} is not a DNS name`)
    let answer: { values: string[]; ttl: number }
    try {
      answer = await Promise.any(
        options.resolvers.map((resolver) => ask(resolver, name, options))
      )
    } catch (error) {
      options.signal?.throwIfAborted()
      throw new RetrievalError(
        'unavailable',
        `No DNS resolver answered for ${name}`,
        {
          cause: error,
        }
      )
    }
    ttl = Math.min(ttl, answer.ttl)
    // A name with several records is read in order, and the first one this gateway can follow wins.
    const value = answer.values.find((item) =>
      /^\/(ipfs|ipns)\/[^/]/.test(item)
    )
    if (value == null)
      throw new RetrievalError('no-dnslink', `${name} has no DNSLink record`)
    const [, namespace, target = '', ...rest] = value.split('/')
    const path = rest
      .filter((segment) => segment !== '')
      .map((segment) => {
        try {
          return decodeURIComponent(segment)
        } catch {
          return segment
        }
      })
    if (namespace === 'ipfs') {
      try {
        return { cid: CID.parse(target), path, ttl }
      } catch (error) {
        throw new RetrievalError(
          'no-dnslink',
          `The DNSLink record of ${name} names no valid CID`,
          {
            cause: error,
          }
        )
      }
    }
    if (!isDomain(target))
      throw new RetrievalError(
        'unsupported',
        `${name} points at an IPNS key, which this gateway does not resolve`
      )
    if (path.length > 0)
      throw new RetrievalError(
        'unsupported',
        `${name} points at a path under another name`
      )
    name = target.toLowerCase()
  }
  throw new RetrievalError(
    'unsupported',
    `${domain} points through too many names`
  )
}
