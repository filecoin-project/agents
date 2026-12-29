/**
 * Provider lookup with delegated routing. It asks every router at once and
 * hands out each usable provider as soon as its line arrives, so the first
 * block request starts before the slowest router answers.
 *
 * @see https://specs.ipfs.tech/routing/http-routing-v1/
 * @see https://specs.ipfs.tech/ipips/ipip-0484/
 * @module
 */

import type { Cid } from '@filecoin-project/unixfs/cid'
import { isIp } from 'iso-ip-codec'

/** The multicodec name of a trustless HTTP gateway in a routing record. */
const GATEWAY_PROTOCOL = 'transport-ipfs-gateway-http'

/** The most providers kept for one CID. */
export const MAX_PROVIDERS = 8

/** Milliseconds one router may take before its answer no longer counts. */
const ROUTER_TIMEOUT_MS = 8000

/** A peer record of a delegated routing answer. */
export interface PeerRecord {
  Schema?: string
  Addrs?: string[]
  Protocols?: string[]
}

/**
 * The https origin of a DNS multiaddr, such as `/dns/sp.example/tcp/443/https`
 * or `/dns4/sp.example/tcp/8443/tls/http`, or `undefined` for any other
 * address. A browser page on https cannot fetch plain http, and a
 * certificate rarely matches an IP address, so both are skipped. An address
 * with `/tls/sni/{name}` is asked at that name, which its certificate is for.
 *
 * @see https://github.com/multiformats/multiaddr/blob/master/protocols.csv
 *
 * @param addr - The multiaddr text.
 * @param allowHttp - Also accept plain http, for local development.
 */
export function gatewayOrigin(
  addr: string,
  allowHttp = false
): string | undefined {
  const match =
    /^\/(?:dns[46]?|ip4)\/([^/]+)\/tcp\/(\d+)\/(https|http|tls\/http|tls\/sni\/[^/]+\/http)$/.exec(
      addr
    )
  if (match == null) return undefined
  const [, address, port, scheme = ''] = match
  const plain = scheme === 'http'
  if (plain && !allowHttp) return undefined
  // With `/tls/sni/{name}` the certificate is for that name, so the name is the host to ask.
  const sni = /^tls\/sni\/([^/]+)\/http$/.exec(scheme)?.[1]
  const host = sni ?? address
  if (addr.startsWith('/ip4/') && !plain && sni == null) return undefined
  try {
    const url = new URL(`${plain ? 'http' : 'https'}://${host}:${port}`)
    if (!allowHttp) {
      const bare =
        url.hostname.startsWith('[') && url.hostname.endsWith(']')
          ? url.hostname.slice(1, -1)
          : url.hostname
      if (bare === 'localhost' || bare.endsWith('.localhost') || isIp(bare)) {
        return undefined
      }
    }
    return url.origin
  } catch {
    return undefined
  }
}

/** The most gateway origins taken from one peer. A peer may list the same server under many addresses. */
const MAX_PEER_ORIGINS = 2

/**
 * The HTTP origins of a peer record that speak `protocol` and that a browser
 * can use, in the order the peer lists them. When the first is down, the peer
 * can still answer on the second.
 *
 * @param record - A delegated routing peer record.
 * @param options - Protocol filter, plain-http opt-in, and maximum origins per peer.
 */
export function peerOrigins(
  record: PeerRecord,
  options: { protocol?: string; allowHttp?: boolean; limit?: number } = {}
): string[] {
  const {
    protocol = GATEWAY_PROTOCOL,
    allowHttp = false,
    limit = MAX_PEER_ORIGINS,
  } = options
  if (record.Schema !== 'peer') return []
  if (record.Protocols?.includes(protocol) !== true) return []
  const origins = new Set<string>()
  for (const addr of record.Addrs ?? []) {
    const origin = gatewayOrigin(addr, allowHttp)
    if (origin != null) origins.add(origin)
    if (origins.size >= limit) break
  }
  return [...origins]
}

/** Yield the peer records of an NDJSON or JSON routing answer as they arrive. */
async function* readRecords(response: Response): AsyncGenerator<PeerRecord> {
  if (response.body == null) return
  if (!(response.headers.get('content-type') ?? '').includes('ndjson')) {
    const body = (await response.json()) as { Providers?: PeerRecord[] | null }
    yield* body.Providers ?? []
    return
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (value != null) buffer += value
      const lines = buffer.split('\n')
      buffer = done ? '' : (lines.pop() ?? '')
      for (const line of lines) {
        if (line.trim() === '') continue
        try {
          yield JSON.parse(line) as PeerRecord
        } catch {
          // A damaged line costs one provider, not the answer.
        }
      }
      if (done) return
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

/**
 * The address of a router's provider list for a CID. Filtering by `protocol`
 * leaves out peers that only speak Bitswap. For a well-known CID that is 2 kB
 * in place of 200 kB. The Worker preloads the same address, so it is built in
 * one place.
 *
 * @param router - The router's base URL, such as `https://cid.contact`.
 * @param cid - The CID to look up, as a CID or its text.
 * @param protocol - The transport protocol filter. Defaults to trustless HTTP gateways.
 */
export function providersUrl(
  router: string,
  cid: Cid | string,
  protocol = GATEWAY_PROTOCOL
): string {
  const base = router.endsWith('/') ? router : `${router}/`
  const url = new URL(`routing/v1/providers/${cid}`, base)
  url.searchParams.set('filter-protocols', protocol)
  return url.href
}

/** What {@link findProviders} needs. */
export interface RoutingOptions {
  /** Router base URLs, such as `https://cid.contact`. */
  routers: readonly string[]
  /** Fetch for the routing requests. Tests inject fakes. */
  fetch?: typeof fetch
  /** Stops every lookup. */
  signal?: AbortSignal
  /** Accept plain-http gateways, for local development. */
  allowHttp?: boolean
  /**
   * Send no `Accept` header, so the request matches the one a
   * `<link rel="preload">` made and the browser answers from it. The router
   * then answers with JSON in one piece, not with NDJSON.
   */
  preloaded?: boolean
  /** Called with each new gateway origin, in the order the routers list them. */
  onProvider: (origin: string) => void
}

/**
 * Ask every router for the providers of a CID, at the same time. It calls
 * `onProvider` for each distinct gateway origin as its record arrives, and
 * resolves once every router has answered, failed, or timed out. A router
 * that fails is skipped: the lookup fails only by finding nothing.
 *
 * @param cid - The CID to look up, usually a root.
 * @param options - The routers and the callback.
 * @see https://specs.ipfs.tech/routing/http-routing-v1/#response-status-codes
 *
 * @returns Whether a router answered in full. An empty list is then an answer, not a failure.
 */
export async function findProviders(
  cid: Cid,
  options: RoutingOptions
): Promise<boolean> {
  const seen = new Set<string>()
  let answered = false
  const run = options.fetch ?? fetch
  const stop = new AbortController()
  const forward = (): void => stop.abort(options.signal?.reason)
  options.signal?.addEventListener('abort', forward, { once: true })
  if (options.signal?.aborted === true) forward()
  await Promise.allSettled(
    options.routers.map(async (router) => {
      const response = await run(providersUrl(router, cid), {
        ...(options.preloaded !== true && {
          headers: { Accept: 'application/x-ndjson' },
        }),
        signal: AbortSignal.any([
          stop.signal,
          AbortSignal.timeout(ROUTER_TIMEOUT_MS),
        ]),
      })
      if (!response.ok) {
        await response.body?.cancel()
        // A 404 is the router's way to say that it knows no provider: an answer with no results.
        if (response.status === 404) answered = true
        return
      }
      for await (const record of readRecords(response)) {
        for (const origin of peerOrigins(record, {
          allowHttp: options.allowHttp === true,
        })) {
          if (seen.has(origin)) continue
          seen.add(origin)
          options.onProvider(origin)
          if (seen.size >= MAX_PROVIDERS) {
            answered = true
            stop.abort()
            return
          }
        }
      }
      answered = true
    })
  )
  options.signal?.removeEventListener('abort', forward)
  return answered
}
