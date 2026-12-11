/**
 * Piece loading, verification store, and download routes for piece origins in
 * the service worker.
 *
 * @module
 */

import type { Cid } from '@filecoin-project/unixfs/cid'
import { RetrievalError } from '../ipfs/errors.ts'
import { findProviders } from '../ipfs/routing.ts'
import { parseNetwork, providerBase } from '../piece/lookup.ts'
import {
  type LoadRequest,
  PieceLoader,
  type PieceStore,
  type VerifiedPiece,
} from '../piece/piece.ts'
import { cidLabel, type Site } from '../shared/address.ts'
import {
  ALLOW_HTTP,
  FILECOIN_API,
  MAX_PIECE_BYTES,
  ROUTERS,
} from '../shared/config.ts'
import { PROVIDER_ID, parsePiece } from '../shared/piece.ts'
import type { PieceReply, Stat } from '../shared/protocol.ts'
import { parseRange, resolveRange } from '../shared/range.ts'
import {
  attachment,
  type FileBody,
  failure,
  fileResponse,
  json,
} from './http.ts'

declare const self: ServiceWorkerGlobalScope

/**
 * The cache of a piece's chunks. Page script can write it too. A copy found
 * here is hashed again before it is used, and every chunk is checked against
 * a SHA-256 in the worker's memory each time it is read.
 */
export const PIECE_CACHE = 'fp-piece-v1'

/** Milliseconds the routers get to say whether a CAR's root is listed. */
const ROOT_LISTED_MS = 5000

/** A piece's chunks in the Cache API, one entry for each. */
const pieceStore: PieceStore = {
  async get(key) {
    const cache = await caches.open(PIECE_CACHE)
    const response = await cache.match(`/_fp/piece-data/${key}`)
    return response == null
      ? undefined
      : new Uint8Array(await response.arrayBuffer())
  },
  async set(key, bytes) {
    const cache = await caches.open(PIECE_CACHE)
    await cache.put(`/_fp/piece-data/${key}`, new Response(bytes as BodyInit))
  },
  async clear(prefix) {
    if (prefix === '') {
      await caches.delete(PIECE_CACHE)
      return
    }
    const cache = await caches.open(PIECE_CACHE)
    const start = `/_fp/piece-data/${prefix}`
    for (const request of await cache.keys())
      if (new URL(request.url).pathname.startsWith(start))
        await cache.delete(request)
  },
}

/** Piece-origin state and route handlers bound to a single origin. */
export interface PieceService {
  /** The underlying loader for this piece origin. */
  readonly loader: PieceLoader
  /** Ensure the piece is loaded and verified, notifying `onLoaded` when the active copy changes. */
  verifiedPiece(event: FetchEvent, url: URL): Promise<VerifiedPiece>
  /** `GET /_fp/api/piece`: report status, starting the load on the first request. */
  pieceStatus(event: FetchEvent, url: URL): Promise<Response>
  /** `GET /_fp/piece`: serve the checked piece as an attachment download. */
  pieceDownload(event: FetchEvent, url: URL): Promise<Response>
  /** Whether a checked CAR's root is also listed by a delegated router. */
  rootListed(root: Cid): Promise<boolean>
}

/** The stat of a piece that is one file. Only the root names it. */
export function pieceFileStat(
  file: VerifiedPiece,
  own: readonly string[]
): Stat {
  if (own.length > 0)
    throw new RetrievalError('not-found', 'This piece is one file')
  return {
    cid: file.piece.cid.toString(),
    kind: 'file',
    size: file.piece.size,
    type: file.type,
    ...(file.encrypted && { encrypted: true }),
  }
}

/**
 * Open a range of the checked piece as a file. The range applies only while
 * `If-Range` names the PieceCID.
 *
 * @throws {RetrievalError} `bad-range` when no byte is in the range.
 */
export function openPiece(
  file: VerifiedPiece,
  stat: Stat,
  request: Request
): FileBody {
  const ifRange = request.headers.get('if-range')
  const head = request.method === 'HEAD'
  const range =
    head || (ifRange != null && ifRange !== `"${stat.cid}"`)
      ? undefined
      : parseRange(request.headers.get('range'))
  const selected = resolveRange(range, stat.size)
  if (selected == null) {
    const error = new RetrievalError(
      'bad-range',
      'No byte of the file is in the range'
    )
    error.size = stat.size
    throw error
  }
  return {
    stat,
    ...selected,
    body: head ? null : file.stream(selected.start, selected.end),
  }
}

/**
 * What a request says about where the piece is: the `network` and
 * `provider` of its own URL, or of the page it came from.
 */
async function loadRequest(event: FetchEvent, url: URL): Promise<LoadRequest> {
  let params = url.searchParams
  if (
    event.request.mode !== 'navigate' &&
    !params.has('network') &&
    !params.has('provider')
  ) {
    const client =
      event.clientId === '' ? undefined : await self.clients.get(event.clientId)
    const from = client?.url ?? event.request.referrer
    if (from !== '') params = new URL(from).searchParams
  }
  const given = params.get('provider')
  return {
    network: parseNetwork(params.get('network')),
    hint: providerBase(given, ALLOW_HTTP),
    ...(given != null && PROVIDER_ID.test(given) && { providerId: given }),
  }
}

/**
 * Create the piece service for a piece origin, or `undefined` on any other
 * origin.
 *
 * @param site - The parsed origin site.
 * @param onLoaded - Called whenever a newly verified piece replaces the active copy.
 */
export function createPieceService(
  site: Site | undefined,
  onLoaded: (loaded: VerifiedPiece) => void
): PieceService | undefined {
  const piece = site?.kind === 'piece' ? parsePiece(site.piece) : undefined
  if (piece == null) return undefined

  const loader = new PieceLoader(piece, {
    store: pieceStore,
    api: FILECOIN_API,
    routers: ROUTERS,
    allowHttp: ALLOW_HTTP,
    ...(MAX_PIECE_BYTES != null && { maxBytes: MAX_PIECE_BYTES }),
    async free() {
      const { quota, usage } = await navigator.storage.estimate()
      return quota == null ? undefined : quota - (usage ?? 0)
    },
  })

  let served: VerifiedPiece | undefined
  let rootAnswer: { root: Cid; listed: Promise<boolean> } | undefined

  const verifiedPiece = async (
    event: FetchEvent,
    url: URL
  ): Promise<VerifiedPiece> => {
    const loaded =
      loader.verified ?? (await loader.load(await loadRequest(event, url)))
    if (served !== loaded) {
      served = loaded
      onLoaded(loaded)
    }
    return loaded
  }

  return {
    loader,
    verifiedPiece,
    async pieceStatus(event, url) {
      const { phase } = loader.status
      // A page that has just opened starts a failed load again. A load that the worker lost
      // when it restarted starts again with any request.
      if (
        phase === 'idle' ||
        (phase === 'failed' && url.searchParams.has('start'))
      )
        event.waitUntil(
          loader.load(await loadRequest(event, url)).catch(() => undefined)
        )
      return json({
        piece: loader.piece.cid.toString(),
        status: loader.status,
      } satisfies PieceReply)
    },
    async pieceDownload(event, url) {
      const { request } = event
      try {
        const file = await verifiedPiece(event, url)
        const stat: Stat = {
          cid: file.piece.cid.toString(),
          kind: 'file',
          size: file.piece.size,
          type:
            file.kind === 'car'
              ? 'application/vnd.ipld.car'
              : 'application/octet-stream',
        }
        const response = fileResponse(
          openPiece(file, stat, request),
          request,
          url,
          site
        )
        response.headers.set(
          'content-disposition',
          attachment(`${stat.cid}${file.kind === 'car' ? '.car' : ''}`)
        )
        return response
      } catch (error) {
        return failure(error)
      }
    },
    rootListed(root) {
      if (rootAnswer?.root === root) return rootAnswer.listed
      const listed =
        cidLabel(root) == null
          ? Promise.resolve(false)
          : new Promise<boolean>((resolve) => {
              const found = new AbortController()
              void findProviders(root, {
                routers: ROUTERS,
                allowHttp: ALLOW_HTTP,
                signal: AbortSignal.any([
                  AbortSignal.timeout(ROOT_LISTED_MS),
                  found.signal,
                ]),
                onProvider() {
                  resolve(true)
                  found.abort()
                },
              }).then(
                () => resolve(false),
                () => resolve(false)
              )
            })
      const answer = { root, listed }
      rootAnswer = answer
      // Only a yes is kept: a router that was slow or down is asked again the next time.
      void listed.then((yes) => {
        if (!yes && rootAnswer === answer) rootAnswer = undefined
      })
      return listed
    },
  }
}
