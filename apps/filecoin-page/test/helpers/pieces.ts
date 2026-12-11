/**
 * Test fixtures for pieces: CARs and files as pieces with their PieceCID
 * v2, and a fake Filecoin API, storage providers, and router that serve
 * them. It runs in process as a `fetch` function for the unit tests, and
 * the end-to-end setup serves the same answers over HTTP.
 *
 * @module
 */

import {
  type Cid,
  decodeCid,
  equalCidBytes,
  parseCid,
} from '@filecoin-project/unixfs/cid'
import { digest } from '@hugomrdias/commp-wasm'
import { CarWriter } from '@ipld/car'
import type { PieceStore } from '../../src/piece/piece.ts'
import { type Dag, multiaddr } from './fixture.ts'

/** A piece in memory. */
export interface StoredPiece {
  cid: Cid
  bytes: Uint8Array
}

/**
 * The PieceCID v2 of some bytes.
 *
 * @param bytes - The piece's bytes, 65 or more.
 */
export function pieceOf(bytes: Uint8Array): StoredPiece {
  return {
    cid: decodeCid(new Uint8Array([1, 0x55, ...digest(bytes).bytes])),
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
  const { writer, out } = CarWriter.create([dag.root as never])
  const parts: Uint8Array[] = []
  const reading = (async () => {
    for await (const part of out) parts.push(part)
  })()
  const blocks = [...dag.blocks].map(([key, bytes]) => ({
    cid: parseCid(key),
    bytes,
  }))
  const root = blocks.findIndex((block) => equalCidBytes(block.cid, dag.root))
  const [first] = blocks.splice(root, 1)
  if (first == null) throw new Error('The DAG has no root block')
  if (rootLast) blocks.push(first)
  else blocks.unshift(first)
  for (const block of blocks) await writer.put(block as never)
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
  /** PieceCIDs sent with one bit flipped, even on an otherwise good provider. */
  tampered?: readonly string[]
  /** Mainnet data set metadata by lowercase owner address, for `/v1/mainnet/data-sets`. */
  dataSets?: Record<string, Record<string, string>>
  /** Base URL of the fake Filecoin API. Defaults to {@link API}. */
  api?: string
  /** Base URL of the fake IPNI router. Defaults to {@link ROUTER}. */
  router?: string
  /**
   * How `/get/` and `/piece/` redirects are handled. `'follow'` (default)
   * resolves them in process for unit tests; `'manual'` returns HTTP 302/301
   * responses for serving over a real HTTP server.
   */
  redirects?: 'follow' | 'manual'
}

/** The fake API's base URL. */
export const API = 'https://api.test'
/** The fake router's base URL. */
export const ROUTER = 'https://router.test'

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
  const api = options.api ?? API
  const router = options.router ?? ROUTER
  const manual = options.redirects === 'manual'
  const tampered = new Set(options.tampered ?? [])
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
    if (url.origin === router && url.pathname.startsWith('/routing/')) {
      const cid = url.pathname.split('/').at(-1) ?? ''
      const origins = options.ipni?.[cid] ?? []
      const Providers = origins.map((origin) => ({
        Schema: 'peer',
        ID: `12D3Koo${new URL(origin).hostname}`,
        Addrs: [multiaddr(origin)],
        Protocols: ['transport-filecoin-piece-http'],
      }))
      if (Providers.length === 0) return json({ Providers: null }, 404)
      return json({ Providers })
    }
    if (
      url.origin === api &&
      (url.pathname.startsWith('/get/') || url.pathname.startsWith('/v1/'))
    ) {
      const get = /^\/get\/([^/]+)$/.exec(url.pathname)
      const network = get
        ? (url.searchParams.get('network') ?? 'mainnet')
        : (url.pathname.split('/')[2] ?? '')
      const index = options.index?.[network] ?? {}
      if (get != null) {
        const [best] = index[get[1] ?? ''] ?? []
        if (best == null) return json({ error: { code: 'not_found' } }, 404)
        const target = `${best}/piece/${get[1]}`
        if (manual)
          return new Response(null, {
            status: 302,
            headers: { location: target },
          })
        return await handle(new URL(target), init)
      }
      if (url.pathname.endsWith('/pieces')) {
        const pieceCid = url.searchParams.get('pieceCid') ?? ''
        return json({
          data: (index[pieceCid] ?? []).map((origin) => ({
            pieceCid,
            removed: false,
            providerId: String(ids.indexOf(origin) + 1),
          })),
        })
      }
      if (url.pathname.endsWith('/data-sets')) {
        const payer = url.searchParams.get('payer') ?? ''
        const metadata =
          network === 'mainnet' ? options.dataSets?.[payer] : undefined
        return json({
          data:
            metadata == null
              ? []
              : [{ dataSetId: '7', metadata, deleted: false }],
          nextCursor: null,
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
    if (route === 'piece' && behavior.old !== true) {
      if (manual)
        return new Response(null, {
          status: 301,
          headers: { location: `/public/${cid}` },
        })
      return await handle(new URL(`${url.origin}/public/${cid}`), init)
    }
    const piece = byCid.get(cid)
    if (
      (route !== 'public' && route !== 'piece') ||
      (route === 'public' && behavior.old === true) ||
      piece == null
    )
      return at(new Response('not found', { status: 404 }), url.href)
    if (head)
      return at(
        new Response(null, {
          status: 200,
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': String(piece.bytes.length),
            etag: `"${cid}"`,
          },
        }),
        url.href
      )
    let bytes = piece.bytes
    if (behavior.corrupt === true || tampered.has(cid)) {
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
        {
          headers: {
            'content-type': 'application/octet-stream',
            ...(behavior.stall !== true && {
              'content-length': String(bytes.length),
            }),
            etag: `"${cid}"`,
          },
        }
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
