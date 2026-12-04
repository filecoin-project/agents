/**
 * Test fixtures for pieces: CARs and files as pieces with their PieceCID
 * v2, and a fake Filecoin API, storage providers, and router that serve
 * them. It runs in process as a `fetch` function for the unit tests, and
 * the end-to-end setup serves the same answers over HTTP.
 *
 * @module
 */

import { digest } from '@hugomrdias/commp-wasm'
import { CarWriter } from '@ipld/car'
import { CID } from 'multiformats/cid'
import type { PieceStore } from '../../src/piece/piece.ts'
import type { Dag } from './fixture.ts'

/** A piece in memory. */
export interface StoredPiece {
  cid: CID
  bytes: Uint8Array
}

/**
 * The PieceCID v2 of some bytes.
 *
 * @param bytes - The piece's bytes, 65 or more.
 */
export function pieceOf(bytes: Uint8Array): StoredPiece {
  return {
    cid: CID.decode(new Uint8Array([1, 0x55, ...digest(bytes).bytes])),
    bytes,
  }
}

/**
 * A DAG as a CARv1 with one root.
 *
 * @param dag - The DAG.
 * @param rootLast - Write the root's block last, as `filecoin put` does.
 */
export async function carOf(dag: Dag, rootLast = false): Promise<Uint8Array> {
  const { writer, out } = CarWriter.create([dag.root])
  const parts: Uint8Array[] = []
  const reading = (async () => {
    for await (const part of out) parts.push(part)
  })()
  const blocks = [...dag.blocks].map(([key, bytes]) => ({
    cid: CID.parse(key),
    bytes,
  }))
  const root = blocks.findIndex((block) => block.cid.equals(dag.root))
  const [first] = blocks.splice(root, 1)
  if (first == null) throw new Error('The DAG has no root block')
  if (rootLast) blocks.push(first)
  else blocks.unshift(first)
  for (const block of blocks) await writer.put(block)
  await writer.close()
  await reading
  const car = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) {
    car.set(part, at)
    at += part.length
  }
  return car
}

/** A piece store in memory. */
export function memoryPieceStore(): PieceStore & {
  map: Map<string, Uint8Array>
} {
  const map = new Map<string, Uint8Array>()
  return {
    map,
    get: async (key) => map.get(key),
    set: async (key, bytes) => void map.set(key, bytes),
    clear: async (prefix) => {
      for (const key of [...map.keys()])
        if (key.startsWith(prefix)) map.delete(key)
    },
  }
}

/** How one fake storage provider behaves. */
export interface PieceProviderBehavior {
  /** Flip a bit in the middle of every piece. */
  corrupt?: boolean
  /** End every piece this many bytes early. */
  cut?: number
  /** Send this many extra bytes after every piece. */
  extra?: number
  /** Send the headers and half of the piece, then nothing. */
  stall?: boolean
  /** Fail every request with a network error. */
  down?: boolean
  /** Answer `/public/` with 404, as a Curio from before that route does. */
  old?: boolean
  /** The PieceCIDs this provider has. Without it, every piece. */
  only?: string[]
}

/** What {@link fakePieceWeb} serves. */
export interface PieceWebOptions {
  /** Storage providers by origin. */
  providers: Record<string, PieceProviderBehavior>
  /**
   * The Filecoin API's index: for each network, the provider origins that
   * hold each PieceCID, the API's own choice first.
   */
  index?: Partial<Record<string, Record<string, string[]>>>
  /** The provider origins IPNI lists for each PieceCID. */
  ipni?: Record<string, string[]>
  /** The CIDs for which the router lists a trustless gateway. */
  gateways?: string[]
}

/** The fake API's base URL. */
export const API = 'https://api.test'
/** The fake router's base URL. */
export const ROUTER = 'https://router.test'

/** A multiaddr for an origin. */
function multiaddr(origin: string): string {
  const { hostname, port, protocol } = new URL(origin)
  const scheme = protocol === 'https:' ? 'https' : 'http'
  const host = /^\d+\.\d+\.\d+\.\d+$/.test(hostname) ? 'ip4' : 'dns'
  return `/${host}/${hostname}/tcp/${port || (scheme === 'https' ? 443 : 80)}/${scheme}`
}

/**
 * A fake web for pieces: the API at {@link API}, a router at {@link ROUTER},
 * and one storage provider for each entry of `providers`. A redirect is
 * followed inside the fake, and the answer's `url` names where it ended.
 *
 * @param pieces - The pieces every provider holds.
 * @param options - The providers, the API's index, and what the router lists.
 */
export function fakePieceWeb(
  pieces: StoredPiece[],
  options: PieceWebOptions
): { fetch: typeof fetch; log: string[] } {
  const log: string[] = []
  const byCid = new Map(pieces.map((piece) => [piece.cid.toString(), piece]))
  const ids = Object.keys(options.providers)
  const at = (response: Response, url: string): Response => {
    Object.defineProperty(response, 'url', { value: url })
    return response
  }
  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })

  const handle = async (
    url: URL,
    init: RequestInit | undefined
  ): Promise<Response> => {
    const head = init?.method === 'HEAD'
    log.push(`${head ? 'HEAD ' : ''}${url.href}`)
    if (url.origin === ROUTER) {
      const cid = url.pathname.split('/').at(-1) ?? ''
      const piece = url.searchParams
        .get('filter-protocols')
        ?.includes('piece-http')
      const origins = piece
        ? (options.ipni?.[cid] ?? [])
        : options.gateways?.includes(cid) === true
          ? ['https://gateway.test']
          : []
      const Providers = origins.map((origin) => ({
        Schema: 'peer',
        ID: `12D3Koo${new URL(origin).hostname}`,
        Addrs: [multiaddr(origin)],
        Protocols: [
          piece
            ? 'transport-filecoin-piece-http'
            : 'transport-ipfs-gateway-http',
        ],
      }))
      if (Providers.length === 0) return json({ Providers: null }, 404)
      return json({ Providers })
    }
    if (url.origin === API) {
      const get = /^\/get\/([^/]+)$/.exec(url.pathname)
      const network = get
        ? (url.searchParams.get('network') ?? 'mainnet')
        : (url.pathname.split('/')[2] ?? '')
      const index = options.index?.[network] ?? {}
      if (get != null) {
        const [best] = index[get[1] ?? ''] ?? []
        if (best == null) return json({ error: { code: 'not_found' } }, 404)
        return await handle(new URL(`${best}/piece/${get[1]}`), init)
      }
      if (url.pathname.endsWith('/pieces')) {
        const cid = url.searchParams.get('cid') ?? ''
        return json({
          data: (index[cid] ?? []).map((origin) => ({
            cid,
            removed: false,
            providerId: String(ids.indexOf(origin) + 1),
          })),
        })
      }
      const provider = /\/providers\/(\d+)$/.exec(url.pathname)
      const origin = ids[Number(provider?.[1]) - 1]
      if (origin == null) return json({ error: { code: 'not_found' } }, 404)
      return json({ data: { serviceUrl: origin, active: true } })
    }
    const behavior = options.providers[url.origin]
    if (behavior == null || behavior.down === true)
      throw new TypeError('fetch failed')
    const [, route, cid = ''] = url.pathname.split('/')
    // Curio answers the old route with a redirect to the new one.
    if (route === 'piece' && behavior.old !== true)
      return await handle(new URL(`${url.origin}/public/${cid}`), init)
    const piece = byCid.get(cid)
    if (
      (route !== 'public' && route !== 'piece') ||
      (route === 'public' && behavior.old === true) ||
      piece == null ||
      behavior.only?.includes(cid) === false
    )
      return at(new Response('not found', { status: 404 }), url.href)
    if (head) return at(new Response(null, { status: 200 }), url.href)
    let bytes = piece.bytes
    if (behavior.corrupt === true) {
      bytes = bytes.slice()
      const middle = bytes.length >> 1
      bytes[middle] = (bytes[middle] as number) ^ 1
    }
    if (behavior.cut != null)
      bytes = bytes.subarray(0, bytes.length - behavior.cut)
    if (behavior.extra != null) {
      const longer = new Uint8Array(bytes.length + behavior.extra)
      longer.set(bytes)
      bytes = longer
    }
    const { signal } = init ?? {}
    const half = bytes.length >> 1
    let sent = 0
    return at(
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent >= bytes.length) {
              controller.close()
              return
            }
            if (behavior.stall === true && sent >= half)
              // Nothing more arrives until the request is aborted.
              return new Promise<void>((resolve) => {
                signal?.addEventListener('abort', () => {
                  controller.error(new DOMException('aborted', 'AbortError'))
                  resolve()
                })
              })
            // Uneven steps, so a chunk boundary falls anywhere.
            const end = Math.min(
              behavior.stall === true ? half : bytes.length,
              sent + 60_000 + (sent % 7)
            )
            controller.enqueue(bytes.slice(sent, end))
            sent = end
          },
        }),
        { headers: { 'content-type': 'application/octet-stream' } }
      ),
      url.href
    )
  }
  return {
    log,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      init?.signal?.throwIfAborted()
      return await handle(
        new URL(
          typeof input === 'string' || input instanceof URL ? input : input.url
        ),
        init
      )
    }) as typeof fetch,
  }
}
