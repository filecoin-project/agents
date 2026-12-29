/**
 * Where a piece can be downloaded. The sources come in the order to try
 * them: the Filecoin API's own choice, the other copies the API's index
 * lists, the providers IPNI lists, and last the provider a link named by
 * its URL. A provider the link named by its number goes to the API, which
 * falls back to it when its index has no copy.
 * Every source is only a place to ask. The bytes are checked against the
 * PieceCID wherever they come from.
 *
 * @see https://api.filecoin.io/docs
 * @module
 */

import type { Cid } from '@filecoin-project/unixfs/cid'
import { isIp, isPublic } from 'iso-ip-codec'
import { type PeerRecord, peerOrigins, providersUrl } from '../ipfs/routing.ts'

/** The Filecoin networks a piece can be stored on. */
const PIECE_NETWORKS = ['mainnet', 'calibration'] as const

/** A Filecoin network. */
export type PieceNetwork = (typeof PIECE_NETWORKS)[number]

/** The multicodec name of a piece endpoint in a routing record. */
const PIECE_PROTOCOL = 'transport-filecoin-piece-http'
/** Milliseconds one lookup request may take. */
const LOOKUP_TIMEOUT_MS = 8000
/** The most providers read from one list. */
const MAX_LISTED = 8

/** One place to ask for a piece. */
export interface PieceSource {
  /** How the source was found. */
  via: 'api' | 'index' | 'ipni' | 'hint'
  /**
   * The URLs to try, in order. A storage provider has two: Curio's
   * `/public/{cid}`, and the older `/piece/{cid}` for a provider that
   * answers the first with 404. The API has one, which redirects.
   */
  urls: string[]
  /** The provider's origin. The API's route names none until it has redirected. */
  origin?: string
}

/** What {@link pieceSources} needs. */
export interface LookupOptions {
  /** The Filecoin API's base URL, such as `https://api.filecoin.io`. */
  api: string
  /** The networks to ask, in order. */
  networks: readonly PieceNetwork[]
  /** Delegated routing base URLs, such as `https://cid.contact`. */
  routers: readonly string[]
  /** A provider's base URL that the piece's link named. */
  hint?: string | undefined
  /** A provider's number that the piece's link named. The API falls back to it when its index has no copy. */
  providerId?: string | undefined
  /** Fetch for the lookups. Tests inject fakes. */
  fetch?: typeof fetch
  /** Accept plain-http providers, for local development. */
  allowHttp?: boolean
  /** Stops the lookups. */
  signal?: AbortSignal
}

/**
 * Read a network name, as `?network=` carries it.
 *
 * @param text - The parameter's value.
 */
export function parseNetwork(text: string | null): PieceNetwork | undefined {
  return PIECE_NETWORKS.find((network) => network === text)
}

/**
 * A provider's base URL that a browser may fetch from, or `undefined`: https,
 * or plain http when `allowHttp` is set, and with no credentials.
 *
 * @param text - The URL as text, such as a `?provider=` value or a service URL.
 * @param allowHttp - Also accept plain http.
 */
export function providerBase(
  text: string | null | undefined,
  allowHttp = false
): string | undefined {
  if (text == null || text === '') return undefined
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:'))
    return undefined
  if (url.username !== '' || url.password !== '') return undefined
  if (!allowHttp) {
    const bare =
      url.hostname.startsWith('[') && url.hostname.endsWith(']')
        ? url.hostname.slice(1, -1)
        : url.hostname
    if (
      bare === 'localhost' ||
      bare.endsWith('.localhost') ||
      (isIp(bare) && !isPublic(bare))
    ) {
      return undefined
    }
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

/** The two piece routes of a provider, the current one first. */
function providerSource(
  via: PieceSource['via'],
  base: string,
  piece: Cid
): PieceSource {
  return {
    via,
    origin: new URL(base).origin,
    urls: [`${base}/public/${piece}`, `${base}/piece/${piece}`],
  }
}

/**
 * The places to ask for a piece, in the order to try them. Each is yielded
 * once, by the provider's origin. The next lookup starts only when the
 * caller asks for another source, so a piece that the first provider serves
 * costs one request to the API.
 *
 * @param piece - The PieceCID v2.
 * @param options - The API, the networks, the routers, and the hint.
 */
export async function* pieceSources(
  piece: Cid,
  options: LookupOptions
): AsyncGenerator<PieceSource, void, undefined> {
  const run = options.fetch ?? fetch
  const allowHttp = options.allowHttp === true
  const api = options.api.replace(/\/+$/, '')
  const seen = new Set<string>()
  const fresh = (source: PieceSource): boolean => {
    if (source.origin == null) return true
    if (seen.has(source.origin)) return false
    seen.add(source.origin)
    return true
  }
  const signal = (): AbortSignal =>
    options.signal == null
      ? AbortSignal.timeout(LOOKUP_TIMEOUT_MS)
      : AbortSignal.any([
          options.signal,
          AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
        ])
  /** A JSON answer, or `undefined` for any failure: a lookup that fails is skipped. */
  const json = async (url: string): Promise<unknown> => {
    try {
      const response = await run(url, { signal: signal() })
      if (!response.ok) {
        await response.body?.cancel()
        return undefined
      }
      return await response.json()
    } catch {
      options.signal?.throwIfAborted()
      return undefined
    }
  }

  for (const network of options.networks) {
    // The API picks the best provider and redirects to it.
    const named =
      options.providerId == null ? '' : `&provider=${options.providerId}`
    yield {
      via: 'api',
      urls: [`${api}/get/${piece}?network=${network}${named}`],
    }
    // The API keeps its choice for ten minutes and cannot learn that a download failed,
    // so the other copies it has indexed come next.
    const listed = (await json(
      `${api}/v1/${network}/pieces?pieceCid=${piece}&limit=50`
    )) as { data?: { providerId?: unknown; removed?: unknown }[] } | undefined
    const ids = new Set<string>()
    for (const copy of listed?.data ?? []) {
      if (copy.removed === true || typeof copy.providerId !== 'string') continue
      if (/^\d+$/.test(copy.providerId)) ids.add(copy.providerId)
      if (ids.size >= MAX_LISTED) break
    }
    for (const id of ids) {
      const provider = (await json(`${api}/v1/${network}/providers/${id}`)) as
        | { data?: { serviceUrl?: unknown; active?: unknown } }
        | undefined
      if (provider?.data?.active === false) continue
      const base = providerBase(
        typeof provider?.data?.serviceUrl === 'string'
          ? provider.data.serviceUrl
          : undefined,
        allowHttp
      )
      if (base == null) continue
      const source = providerSource('index', base, piece)
      if (fresh(source)) yield source
    }
  }

  // IPNI lists the providers that announce a piece endpoint for this multihash.
  for (const router of options.routers) {
    const answer = (await json(providersUrl(router, piece, PIECE_PROTOCOL))) as
      | { Providers?: PeerRecord[] | null }
      | undefined
    let count = 0
    for (const record of answer?.Providers ?? []) {
      const [origin] = peerOrigins(record, {
        protocol: PIECE_PROTOCOL,
        allowHttp,
        limit: 1,
      })
      if (origin == null) continue
      const source = providerSource('ipni', origin, piece)
      if (fresh(source)) {
        count++
        yield source
      }
      if (count >= MAX_LISTED) break
    }
  }

  // The link's own provider, for a piece that is not on chain yet.
  const hint = providerBase(options.hint, allowHttp)
  if (hint != null) {
    const source = providerSource('hint', hint, piece)
    if (fresh(source)) yield source
  }
}
