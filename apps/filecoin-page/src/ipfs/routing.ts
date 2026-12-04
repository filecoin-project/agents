/**
 * Provider lookup with delegated routing. It asks every router at once and
 * hands out each usable provider as soon as its line arrives, so the first
 * block request starts before the slowest router answers.
 *
 * @see https://specs.ipfs.tech/routing/http-routing-v1/
 * @see https://specs.ipfs.tech/ipips/ipip-0484/
 * @module
 */

import type { CID } from 'multiformats/cid'

/** The multicodec name of a trustless HTTP gateway in a routing record. */
const GATEWAY_PROTOCOL = 'transport-ipfs-gateway-http'

/** The most providers kept for one CID. */
export const MAX_PROVIDERS = 8

/** Milliseconds one router may take before its answer no longer counts. */
export const ROUTER_TIMEOUT_MS = 8000

/** A peer record of a delegated routing answer. */
interface PeerRecord {
  Schema?: string
  Addrs?: string[]
  Protocols?: string[]
}

/**
 * The https origin of a DNS multiaddr, such as `/dns/sp.example/tcp/443/https`
 * or `/dns4/sp.example/tcp/8443/tls/http`, or `undefined` for any other
 * address. A browser page on https cannot fetch plain http, and a
 * certificate rarely matches an IP address, so both are skipped. The rule is
 * the one filecoin-api's `/get` route uses.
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
  const [, host, port, scheme] = match
  const plain = scheme === 'http'
  if (plain && !allowHttp) return undefined
  if (addr.startsWith('/ip4/') && !plain) return undefined
  try {
    return new URL(`${plain ? 'http' : 'https'}://${host}:${port}`).origin
  } catch {
    return undefined
  }
}

/** The gateway origin of a peer record, or `undefined` when it has none a browser can use. */
function usableOrigin(
  record: PeerRecord,
  allowHttp: boolean
): string | undefined {
  if (record.Schema !== 'peer') return undefined
  if (record.Protocols?.includes(GATEWAY_PROTOCOL) !== true) return undefined
  for (const addr of record.Addrs ?? []) {
    const origin = gatewayOrigin(addr, allowHttp)
    if (origin != null) return origin
  }
  return undefined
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
 * The address of a router's provider list for a CID. The router leaves out
 * peers that only speak Bitswap. For a well-known CID that is 2 kB in place
 * of 200 kB. The Worker preloads the same address, so it is built in one place.
 *
 * @param router - The router's base URL, such as `https://cid.contact`.
 * @param cid - The CID to look up, as a CID or its text.
 */
export function providersUrl(router: string, cid: CID | string): string {
  const base = router.endsWith('/') ? router : `${router}/`
  const url = new URL(`routing/v1/providers/${cid}`, base)
  url.searchParams.set('filter-protocols', GATEWAY_PROTOCOL)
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
 */
export async function findProviders(
  cid: CID,
  options: RoutingOptions
): Promise<void> {
  const seen = new Set<string>()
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
        return
      }
      for await (const record of readRecords(response)) {
        const origin = usableOrigin(record, options.allowHttp === true)
        if (origin == null || seen.has(origin)) continue
        seen.add(origin)
        options.onProvider(origin)
        if (seen.size >= MAX_PROVIDERS) {
          stop.abort()
          return
        }
      }
    })
  )
  options.signal?.removeEventListener('abort', forward)
}
