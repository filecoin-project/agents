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

import { type Cid, parseCid } from '@filecoin-project/unixfs/cid'
import { pathSegments } from '../shared/path.ts'
import { RetrievalError } from './errors.ts'

/** The DNS record type of TXT. */
const TXT = 16
/** The DNS record type of an alias. */
const CNAME = 5

/** The most `dnslink=/ipns/{domain}` hops followed from one name. */
const MAX_HOPS = 4

/** Milliseconds one resolver may take. */
const RESOLVER_TIMEOUT_MS = 5000

/** Seconds a record is fresh, at least and at most, whatever its TTL says. */
const MIN_TTL = 60
const MAX_TTL = 3600

/**
 * A TTL inside the bounds every DNSLink answer is kept to. A value that is
 * not a number counts as the shortest one.
 *
 * @param ttl - Seconds, from a resolver or from a stored record.
 */
export function clampTtl(ttl: unknown): number {
  if (typeof ttl !== 'number' || !Number.isFinite(ttl)) return MIN_TTL
  return Math.min(MAX_TTL, Math.max(MIN_TTL, ttl))
}

/** What a DNSLink name points at. */
export interface DnsLink {
  /** The root CID. */
  cid: Cid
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
 * strings, which DNS joins without a separator. Inside a string, a
 * backslash and three digits is one byte in decimal, so a space may arrive
 * as `\032` and `é` as `\195\169`, and a backslash before any other
 * character is that character. The bytes of the whole value are read as
 * UTF-8.
 *
 * @see https://www.rfc-editor.org/rfc/rfc1035#section-5.1
 *
 * @param data - The `data` field of an answer.
 */
export function txtValue(data: string): string {
  const parts = [...data.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(
    (match) => match[1] ?? ''
  )
  const bytes: number[] = []
  const encoder = new TextEncoder()
  // A value without quotes is one string, with the same escapes.
  for (const part of parts.length === 0 ? [data] : parts)
    for (const [piece, escaped] of part.matchAll(/\\(\d{3}|.)|[^\\]+|\\/g))
      if (escaped == null) bytes.push(...encoder.encode(piece))
      else if (escaped.length === 3) bytes.push(Number(escaped) & 0xff)
      else bytes.push(...encoder.encode(escaped))
  return new TextDecoder().decode(new Uint8Array(bytes))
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
  const answers = body.Answer ?? []
  const records = answers.filter((record) => record.type === TXT)
  const values = records
    .map((record) => txtValue(record.data ?? ''))
    .filter((value) => value.startsWith('dnslink='))
    .map((value) => value.slice('dnslink='.length))
  // A name that is an alias answers with its CNAME records too. The alias can change
  // as soon as the shortest of them expires, so the whole chain sets the time.
  const ttl = Math.min(
    ...answers
      .filter((record) => record.type === TXT || record.type === CNAME)
      .map((record) => record.TTL ?? MIN_TTL),
    MAX_TTL
  )
  return { values, ttl: clampTtl(ttl) }
}

/** A DNSLink record this gateway can follow: content, or another DNSLink name. */
type Target = { cid: Cid; path: string[] } | { name: string; path: string[] }

/**
 * Read one `dnslink=` value. `undefined` for a value this gateway cannot
 * follow: another namespace, a CID that does not parse, or an IPNS key.
 *
 * @param value - The record's value, such as `/ipfs/bafy…/docs`.
 */
function parseRecord(value: string): Target | undefined {
  const [empty, namespace, target = '', ...rest] = value.split('/')
  if (empty !== '' || target === '') return undefined
  // The same reading as a URL path, so a record and an address name the same file.
  let path: string[]
  try {
    path = pathSegments(rest.join('/'))
  } catch {
    // A path that climbs above its root names nothing.
    return undefined
  }
  if (namespace === 'ipfs') {
    try {
      return { cid: parseCid(target), path }
    } catch {
      return undefined
    }
  }
  if (namespace === 'ipns' && isDomain(target))
    return { name: target.toLowerCase(), path }
  return undefined
}

/**
 * The record of an answer to follow. Resolvers may list a name's records in
 * any order, so the values are sorted first, and every resolver then picks
 * the same one. A malformed record does not hide a valid one.
 */
const pick = (answer: { values: string[] }): Target | undefined => {
  for (const value of [...answer.values].sort()) {
    const target = parseRecord(value)
    if (target != null) return target
  }
  return undefined
}

/** Whether a resolver's answer holds a record this gateway can follow. */
const usable = (answer: { values: string[] }): boolean => pick(answer) != null

/**
 * Ask every resolver at once. The first answer with a usable record wins.
 * An answer without one, such as "no such name" from a resolver with an old
 * negative cache, is kept only for when no resolver has the record.
 *
 * @throws {AggregateError} When no resolver answered at all.
 */
async function askAll(
  domain: string,
  options: DnsLinkOptions
): Promise<{ values: string[]; ttl: number }> {
  let empty: { values: string[]; ttl: number } | undefined
  // The requests still under way when one resolver has the record are stopped.
  const losers = new AbortController()
  const signal =
    options.signal == null
      ? losers.signal
      : AbortSignal.any([options.signal, losers.signal])
  try {
    return await Promise.any(
      options.resolvers.map(async (resolver) => {
        const answer = await ask(resolver, domain, { ...options, signal })
        if (usable(answer)) return answer
        empty ??= answer
        throw new Error('No usable record')
      })
    )
  } catch (error) {
    // An abort is not an answer: a resolver that said "no record" before it does not make it one.
    if (empty != null && options.signal?.aborted !== true) return empty
    throw error
  } finally {
    losers.abort()
  }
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
  // The path of each name on the way, which goes after the path of the name it points at.
  let tail: string[] = []
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    if (!isDomain(name))
      throw new RetrievalError('no-dnslink', `${name} is not a DNS name`)
    let answer: { values: string[]; ttl: number }
    try {
      answer = await askAll(name, options)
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
    const target = pick(answer)
    if (target == null) {
      if (answer.values.some((value) => /^\/ipns\/[^/]/.test(value)))
        throw new RetrievalError(
          'unsupported',
          `${name} points at an IPNS key, which this gateway does not resolve`
        )
      throw new RetrievalError(
        'no-dnslink',
        answer.values.some((value) => value.startsWith('/ipfs/'))
          ? `The DNSLink record of ${name} names no valid CID`
          : `${name} has no DNSLink record`
      )
    }
    if ('cid' in target)
      return { cid: target.cid, path: [...target.path, ...tail], ttl }
    tail = [...target.path, ...tail]
    name = target.name
  }
  throw new RetrievalError(
    'unsupported',
    `${domain} points through too many names`
  )
}
