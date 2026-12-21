/**
 * Test fixtures for pieces: CARs and files as pieces with their PieceCID
 * v2, and a fake Filecoin API, storage providers, and router that serve
 * them. Vitest and the HTTP server for end-to-end tests share the
 * same MSW handlers.
 *
 * @module
 */

import { encodeCar } from '@filecoin-project/car'
import {
  type Cid,
  decodeCid,
  equalCidBytes,
  parseCid,
} from '@filecoin-project/unixfs/cid'
import { digest } from '@hugomrdias/commp-wasm'
import { http, type RequestHandler } from 'msw'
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
export function carOf(dag: Dag, rootLast = false): Uint8Array {
  const blocks = [...dag.blocks].map(([key, bytes]) => ({
    cid: parseCid(key),
    bytes,
  }))
  const root = blocks.findIndex((block) => equalCidBytes(block.cid, dag.root))
  if (root === -1) throw new Error('The DAG has no root block')
  const [first] = blocks.splice(root, 1)
  if (first == null) throw new Error('The DAG has no root block')
  if (rootLast) blocks.push(first)
  else blocks.unshift(first)
  return encodeCar([dag.root], blocks)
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
}

/** The fake API's base URL. */
export const API = 'https://api.test'
/** The fake router's base URL. */
export const ROUTER = 'https://router.test'

/**
 * A fake web for pieces: the API at {@link API}, a router at {@link ROUTER},
 * and one storage provider for each entry of `providers`.
 *
 * @param pieces - The pieces every provider holds.
 * @param options - The providers, the API's index, and what the router lists.
 */
export function fakePieceWeb(
  pieces: StoredPiece[],
  options: PieceWebOptions
): { handlers: RequestHandler[]; log: string[] } {
  const log: string[] = []
  const byCid = new Map(pieces.map((piece) => [piece.cid.toString(), piece]))
  const ids = Object.keys(options.providers)
  const api = options.api ?? API
  const router = options.router ?? ROUTER
  const tampered = new Set(options.tampered ?? [])
  /** Record requests including each hop through the API and provider redirects. */
  const record = (request: Request) => {
    log.push(`${request.method === 'HEAD' ? 'HEAD ' : ''}${request.url}`)
    return new URL(request.url)
  }

  /** Redirect to the provider the API has indexed for this network. */
  const lookup = ({ request }: { request: Request }) => {
    const url = record(request)
    const cid = url.pathname.split('/').at(-1) ?? ''
    const network = url.searchParams.get('network') ?? 'mainnet'
    const [best] = options.index?.[network]?.[cid] ?? []
    if (!best)
      return Response.json({ error: { code: 'not_found' } }, { status: 404 })
    return Response.redirect(`${best}/piece/${cid}`, 302)
  }

  /** Serve a piece from a provider, including partial and stalled transfers. */
  const serve = ({ request }: { request: Request }) => {
    const url = record(request)
    const behavior = options.providers[url.origin]
    if (behavior == null || behavior.down) return Response.error()
    const [, route, cid = ''] = url.pathname.split('/')
    if (route === 'piece' && !behavior.old)
      return Response.redirect(new URL(`/public/${cid}`, url), 301)
    const piece = byCid.get(cid)
    if ((route === 'public' && behavior.old) || !piece)
      return new Response('not found', { status: 404 })
    if (request.method === 'HEAD')
      return new Response(null, {
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(piece.bytes.length),
          etag: `"${cid}"`,
        },
      })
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
    const { signal } = request
    const half = bytes.length >> 1
    let sent = 0
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= bytes.length) {
            controller.close()
            return
          }
          if (behavior.stall === true && sent >= half)
            // Nothing more arrives until the request is aborted.
            return new Promise<void>((resolve) => {
              signal.addEventListener('abort', () => {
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
    )
  }

  const providers = ids.flatMap((origin) =>
    ['piece', 'public'].flatMap((route) => {
      const path = `${origin}/${route}/:cid`
      return [http.get(path, serve), http.head(path, serve)]
    })
  )
  const handlers: RequestHandler[] = [
    http.get(`${router}/routing/v1/providers/:cid`, ({ request, params }) => {
      record(request)
      const origins = options.ipni?.[String(params.cid)] ?? []
      const Providers = origins.map((origin) => ({
        Schema: 'peer',
        ID: `12D3Koo${new URL(origin).hostname}`,
        Addrs: [multiaddr(origin)],
        Protocols: ['transport-filecoin-piece-http'],
      }))
      if (!Providers.length)
        return Response.json({ Providers: null }, { status: 404 })
      return Response.json({ Providers })
    }),
    http.get(`${api}/get/:cid`, lookup),
    http.head(`${api}/get/:cid`, lookup),
    http.get(`${api}/v1/:network/pieces`, ({ request, params }) => {
      const pieceCid = record(request).searchParams.get('pieceCid') ?? ''
      const index = options.index?.[String(params.network)] ?? {}
      return Response.json({
        data: (index[pieceCid] ?? []).map((origin) => ({
          pieceCid,
          removed: false,
          providerId: String(ids.indexOf(origin) + 1),
        })),
      })
    }),
    http.get(`${api}/v1/:network/data-sets`, ({ request, params }) => {
      const payer = record(request).searchParams.get('payer') ?? ''
      const metadata =
        params.network === 'mainnet' ? options.dataSets?.[payer] : undefined
      return Response.json({
        data:
          metadata == null
            ? []
            : [{ dataSetId: '7', metadata, deleted: false }],
        nextCursor: null,
      })
    }),
    http.get(`${api}/v1/:network/providers/:id`, ({ request, params }) => {
      record(request)
      const origin = ids[Number(params.id) - 1]
      if (!origin)
        return Response.json({ error: { code: 'not_found' } }, { status: 404 })
      return Response.json({ data: { serviceUrl: origin, active: true } })
    }),
    ...providers,
  ]
  return { log, handlers }
}
