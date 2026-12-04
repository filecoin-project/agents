/**
 * Piece retrieval: download a whole piece from a storage provider, check it
 * against its PieceCID v2, and serve it from the checked copy.
 *
 * A piece commitment covers the whole piece, so no byte can be checked
 * before the last one has arrived. The bytes stream through the commitment
 * hasher into a store, one chunk at a time, and nothing reads the copy
 * until the commitment matches. The loader keeps a SHA-256 of every stored
 * chunk in memory and checks each chunk again when it is read, because page
 * script on the piece's origin can write the store.
 *
 * Nothing here touches a service worker API, so the tests run it in Node.js.
 *
 * @see https://github.com/filecoin-project/FIPs/blob/master/FRCs/frc-0069.md
 * @module
 */

import { create as createHasher } from '@hugomrdias/commp-wasm'
import type { CID } from 'multiformats/cid'
import { RetrievalError } from '../ipfs/errors.ts'
import { type ByteStore, blockKey } from '../ipfs/network.ts'
import { equalBytes, inlineBytes } from '../ipfs/verify.ts'
import { looksEncrypted, typeFromBytes } from '../shared/media.ts'
import type { Piece } from '../shared/piece.ts'
import { type BlockPlace, CarIndexer } from './car-index.ts'
import { type PieceNetwork, type PieceSource, pieceSources } from './lookup.ts'

/** The largest piece the gateway downloads and checks: 2 GiB. */
export const MAX_PIECE_BYTES = 2 * 1024 ** 3
/** Bytes of one stored chunk. */
export const CHUNK_BYTES = 1024 * 1024
/** Milliseconds a provider may take to send response headers. */
const HEADERS_TIMEOUT_MS = 20_000
/** Milliseconds a download may go without a byte before the next provider is tried. */
const STALL_MS = 30_000
/** Milliseconds a finished download waits to learn whether the CAR's root has an IPFS origin to go to. */
const REDIRECT_WAIT_MS = 5000
/** Bytes of a piece kept to guess a file's type. */
const SNIFF_BYTES = 512
/** Checked chunks kept in memory, so blocks that share a chunk cost one read. */
const RECENT_CHUNKS = 4

/** Where the chunks of a piece are kept, such as the Cache API. */
export interface PieceStore {
  /** The bytes under a key, or `undefined`. */
  get(key: string): Promise<Uint8Array | undefined>
  /** Store bytes under a key. */
  set(key: string, bytes: Uint8Array): Promise<void>
  /** Remove every key that starts with a prefix. An empty prefix removes all. */
  clear(prefix: string): Promise<void>
}

/** How far the loader is, as the page shows it. */
export type PieceStatus =
  | { phase: 'idle' }
  /** Looking for a provider. */
  | { phase: 'finding' }
  /** Reading a copy this browser already holds, to check it again. */
  | { phase: 'checking'; received: number; size: number }
  | { phase: 'downloading'; received: number; size: number; provider: string }
  | {
      phase: 'ready'
      /** A CAR with one root, or one file. */
      kind: 'car' | 'file'
      provider: string
      size: number
    }
  /** The piece is a CAR whose root has an IPFS origin, which opens it block by block. */
  | { phase: 'redirect'; root: string; provider: string }
  | {
      phase: 'failed'
      error: { code: string; message: string; direct?: string }
    }

/** What a link says about where its piece is. */
export interface LoadRequest {
  /** The one network to ask. Without it, mainnet and then calibration. */
  network?: PieceNetwork | undefined
  /** A provider's base URL to ask when no other source has the piece. */
  hint?: string | undefined
  /** A provider's number in the Filecoin API, which the API falls back to. */
  providerId?: string | undefined
}

/** What {@link PieceLoader} needs. */
export interface LoaderOptions {
  /** Where the chunks go. */
  store: PieceStore
  /** The Filecoin API's base URL. */
  api: string
  /** Delegated routing base URLs, for the IPNI lookup. */
  routers: readonly string[]
  /** Fetch for every request. Tests inject fakes. */
  fetch?: typeof fetch
  /** Accept plain-http providers, for local development. */
  allowHttp?: boolean
  /** The largest piece to download. Defaults to {@link MAX_PIECE_BYTES}. */
  maxBytes?: number
  /** Bytes of one stored chunk. Defaults to {@link CHUNK_BYTES}. */
  chunkBytes?: number
  /** Milliseconds a download may go without a byte. Defaults to 30 seconds. */
  stallMs?: number
  /** The bytes the browser can still store, when it says. */
  free?: () => Promise<number | undefined>
  /**
   * Whether a CAR's root has an IPFS origin that can open it: a router lists
   * a gateway for it. The piece's page then goes there, and the download
   * stops. Without this option a CAR is always served from the piece.
   */
  listed?: (root: CID, signal: AbortSignal) => Promise<boolean>
}

/** A CAR piece that opens on its root's IPFS origin instead. */
export interface PieceRedirect {
  /** The CAR's root CID. */
  redirect: CID
  /** The origin of the provider that sent the CAR's header. */
  provider: string
}

/** What a load ends with. */
export type Loaded = VerifiedPiece | PieceRedirect

/** What the store keeps about a finished download. Page script can write it, so nothing here is trusted. */
interface Meta {
  id: string
  provider: string
  chunkBytes: number
}

const sha256 = async (bytes: Uint8Array): Promise<Uint8Array> =>
  new Uint8Array(
    await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)
  )

/**
 * Everything learned from one pass over a piece's bytes: the commitment,
 * the SHA-256 of every chunk, the CAR index, and the first bytes.
 */
class Ingest {
  readonly car = new CarIndexer()
  readonly digests: Uint8Array[] = []
  head = new Uint8Array(0)
  readonly #hasher = createHasher()
  readonly #buffer: Uint8Array
  #filled = 0
  readonly #piece: Piece
  /** Where full chunks go, or `undefined` for a pass over chunks that are stored already. */
  readonly #sink:
    | ((index: number, chunk: Uint8Array) => Promise<void>)
    | undefined

  constructor(
    piece: Piece,
    chunkBytes: number,
    sink?: (index: number, chunk: Uint8Array) => Promise<void>
  ) {
    this.#piece = piece
    this.#buffer = new Uint8Array(Math.min(chunkBytes, piece.size))
    this.#sink = sink
  }

  /** Take the next bytes of the piece. Resolves once every chunk they fill is stored. */
  async write(bytes: Uint8Array): Promise<void> {
    this.#hasher.write(bytes)
    this.car.push(bytes)
    if (this.head.length < SNIFF_BYTES) {
      const more = bytes.subarray(0, SNIFF_BYTES - this.head.length)
      const head = new Uint8Array(this.head.length + more.length)
      head.set(this.head)
      head.set(more, this.head.length)
      this.head = head
    }
    let at = 0
    while (at < bytes.length) {
      const part = bytes.subarray(at, at + this.#buffer.length - this.#filled)
      this.#buffer.set(part, this.#filled)
      this.#filled += part.length
      at += part.length
      if (this.#filled === this.#buffer.length) await this.#flush()
    }
  }

  async #flush(): Promise<void> {
    const chunk = this.#buffer.slice(0, this.#filled)
    this.#filled = 0
    const index = this.digests.length
    this.digests.push(await sha256(chunk))
    await this.#sink?.(index, chunk)
  }

  /** Store the last chunk and compare the commitment with the PieceCID. */
  async finish(): Promise<boolean> {
    if (this.#filled > 0) await this.#flush()
    try {
      const { digest } = this.#hasher.digest()
      return equalBytes(digest, this.#piece.cid.multihash.digest)
    } catch {
      // The hasher refuses a payload under its smallest size, which no PieceCID names.
      return false
    } finally {
      this.dispose()
    }
  }

  /** Free the hasher's memory. */
  dispose(): void {
    try {
      this.#hasher.free()
    } catch {
      // Freed already.
    }
  }
}

/** A piece whose bytes matched its PieceCID, read from the stored copy. */
export class VerifiedPiece {
  /** The piece. */
  readonly piece: Piece
  /** A CAR with one root, or one file. */
  readonly kind: 'car' | 'file'
  /** The CAR's root. */
  readonly root: CID | undefined
  /** A file's content type, guessed from its first bytes. */
  readonly type: string
  /** Whether a file's first bytes look like a Filecoin Encryption Envelope. */
  readonly encrypted: boolean
  /** The origin of the provider the piece came from. */
  readonly provider: string
  readonly #store: PieceStore
  readonly #id: string
  readonly #chunkBytes: number
  readonly #digests: readonly Uint8Array[]
  readonly #index: ReadonlyMap<string, BlockPlace>
  readonly #damaged: () => void
  readonly #recent = new Map<number, Uint8Array>()

  /** @internal */
  constructor(parts: {
    piece: Piece
    ingest: Ingest
    store: PieceStore
    meta: Meta
    damaged: () => void
  }) {
    const { piece, ingest, store, meta } = parts
    this.piece = piece
    this.provider = meta.provider
    this.#store = store
    this.#id = meta.id
    this.#chunkBytes = meta.chunkBytes
    this.#digests = ingest.digests
    this.#index = ingest.car.index
    this.#damaged = parts.damaged
    const { car } = ingest
    const [root] = car.roots ?? []
    // A CAR is served as content when it has one root and holds that root's block.
    const whole =
      car.complete &&
      car.roots?.length === 1 &&
      root != null &&
      (inlineBytes(root) != null || car.index.has(blockKey(root)))
    this.kind = whole ? 'car' : 'file'
    this.root = whole ? root : undefined
    this.encrypted = !whole && looksEncrypted(ingest.head)
    this.type = whole
      ? 'application/vnd.ipld.car'
      : this.encrypted
        ? 'application/octet-stream'
        : typeFromBytes(ingest.head)
  }

  /** One stored chunk, checked against the SHA-256 taken when the piece was verified. */
  async #chunk(index: number): Promise<Uint8Array> {
    const recent = this.#recent.get(index)
    if (recent != null) return recent
    const stored = await this.#store
      .get(`chunk/${this.#id}/${index}`)
      .catch(() => undefined)
    const expected = this.#digests[index]
    if (
      stored == null ||
      expected == null ||
      !equalBytes(await sha256(stored), expected)
    ) {
      this.#damaged()
      throw new RetrievalError(
        'bad-piece',
        'The copy of the piece in this browser changed after it was checked. Reload to fetch it again.'
      )
    }
    this.#recent.set(index, stored)
    for (const oldest of this.#recent.keys()) {
      if (this.#recent.size <= RECENT_CHUNKS) break
      this.#recent.delete(oldest)
    }
    return stored
  }

  /**
   * A range of the piece's bytes as a stream, one chunk for each pull.
   *
   * @param start - The first byte.
   * @param end - One past the last byte.
   */
  stream(start: number, end: number): ReadableStream<Uint8Array> {
    let at = start
    return new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          if (at >= end) {
            controller.close()
            return
          }
          try {
            const index = Math.floor(at / this.#chunkBytes)
            const chunk = await this.#chunk(index)
            const from = at - index * this.#chunkBytes
            const part = chunk.subarray(
              from,
              Math.min(chunk.length, from + end - at)
            )
            // An empty part would never end the stream. The digests rule it out for a checked copy.
            if (part.length === 0) throw new Error('The piece is cut short')
            at += part.length
            // A copy: the chunk stays in memory for the next read.
            controller.enqueue(part.slice())
          } catch (error) {
            controller.error(error)
          }
        },
      },
      { highWaterMark: 0 }
    )
  }

  /**
   * A range of the piece's bytes in one array, for a block.
   *
   * @param start - The first byte.
   * @param end - One past the last byte.
   */
  async bytes(start: number, end: number): Promise<Uint8Array> {
    const out = new Uint8Array(end - start)
    let at = start
    while (at < end) {
      const index = Math.floor(at / this.#chunkBytes)
      const chunk = await this.#chunk(index)
      const from = at - index * this.#chunkBytes
      const part = chunk.subarray(from, Math.min(chunk.length, from + end - at))
      if (part.length === 0) throw new Error('The piece is cut short')
      out.set(part, at - start)
      at += part.length
    }
    return out
  }

  /**
   * The CAR's blocks as the store of a `Network`. A retrieval then finds
   * every block of the piece "in the store", checks it against its CID as
   * it does any stored block, and asks no provider.
   */
  get blocks(): ByteStore {
    return {
      get: async (key) => {
        if (!key.startsWith('blocks/')) return undefined
        const place = this.#index.get(key.slice('blocks/'.length))
        return place == null
          ? undefined
          : await this.bytes(place[0], place[0] + place[1])
      },
      set: async () => undefined,
      delete: async () => undefined,
    }
  }
}

/** Whether an error says that the browser's storage is full. */
const full = (error: unknown): boolean =>
  error instanceof Error && error.name === 'QuotaExceededError'

/**
 * The error for storage that filled up during a download.
 *
 * @param direct - The provider's URL of the piece, which the error screen offers instead.
 */
const noSpace = (direct: string): RetrievalError => {
  const error = new RetrievalError(
    'no-space',
    'This browser has no room to keep the piece while it is checked.'
  )
  error.direct = direct
  return error
}

/** Read from a stream, and fail when no byte arrives in time. */
async function readOrStall(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  ms: number
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('stalled')), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** Downloads, checks, and serves one piece. */
export class PieceLoader {
  /** The piece. */
  readonly piece: Piece
  /** How far the load is. */
  status: PieceStatus = { phase: 'idle' }
  readonly #options: LoaderOptions
  readonly #fetch: typeof fetch
  readonly #chunkBytes: number
  #loading: Promise<Loaded> | undefined
  #loaded: Loaded | undefined

  /**
   * @param piece - The piece, as its PieceCID v2 describes it.
   * @param options - The store, the API, and the routers.
   */
  constructor(piece: Piece, options: LoaderOptions) {
    this.piece = piece
    this.#options = options
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init))
    this.#chunkBytes = options.chunkBytes ?? CHUNK_BYTES
  }

  /** The checked piece, once a load has ended with one. */
  get verified(): VerifiedPiece | undefined {
    return this.#loaded instanceof VerifiedPiece ? this.#loaded : undefined
  }

  /**
   * Load the piece: from the copy in the store when it still matches, else
   * from a provider. Calls made while a load runs share it, and a load that
   * failed starts again with the next call.
   *
   * @param request - What the piece's link said about where it is.
   * @throws {RetrievalError} `no-piece`, `unavailable`, `bad-piece`, `too-large`, or `no-space`.
   */
  load(request: LoadRequest = {}): Promise<Loaded> {
    if (this.#loaded != null) return Promise.resolve(this.#loaded)
    // At once, so a status read right after this call no longer shows the last failure.
    if (this.#loading == null) this.status = { phase: 'finding' }
    this.#loading ??= this.#run(request)
      .then(
        (loaded) => {
          this.#loaded = loaded
          this.status =
            loaded instanceof VerifiedPiece
              ? {
                  phase: 'ready',
                  kind: loaded.kind,
                  provider: loaded.provider,
                  size: this.piece.size,
                }
              : {
                  phase: 'redirect',
                  root: loaded.redirect.toString(),
                  provider: loaded.provider,
                }
          return loaded
        },
        (error: unknown) => {
          const known = error instanceof RetrievalError
          this.status = {
            phase: 'failed',
            error: {
              code: known ? error.code : 'failed',
              message: known ? error.message : 'The piece could not be loaded',
              ...(known && error.direct != null && { direct: error.direct }),
            },
          }
          throw error
        }
      )
      .finally(() => {
        this.#loading = undefined
      })
    return this.#loading
  }

  /** The sources of this piece for a request. */
  #sources(request: LoadRequest): AsyncGenerator<PieceSource, void, undefined> {
    return pieceSources(this.piece.cid, {
      api: this.#options.api,
      networks:
        request.network == null
          ? ['mainnet', 'calibration']
          : [request.network],
      routers: this.#options.routers,
      hint: request.hint,
      providerId: request.providerId,
      fetch: this.#fetch,
      allowHttp: this.#options.allowHttp === true,
    })
  }

  async #run(request: LoadRequest): Promise<Loaded> {
    const { piece } = this
    const { store } = this.#options
    const local = await this.#fromStore()
    if (local != null) return local
    this.status = { phase: 'finding' }
    // What a download left behind when the worker stopped in the middle of it.
    await store.clear('').catch(() => undefined)
    if (piece.size > (this.#options.maxBytes ?? MAX_PIECE_BYTES))
      throw await this.#refuse(
        'too-large',
        'This piece is larger than the gateway downloads and checks.',
        request
      )
    const free = await this.#options.free?.().catch(() => undefined)
    if (free != null && free < piece.size)
      throw await this.#refuse(
        'no-space',
        'This browser has no room to keep the piece while it is checked.',
        request
      )
    let asked = 0
    let mismatch = false
    /** The provider origins that have answered. The API's choice is also in its index, and is asked once. */
    const answered = new Set<string>()
    for await (const source of this.#sources(request)) {
      if (source.origin != null && answered.has(source.origin)) continue
      for (const url of source.urls) {
        const outcome = await this.#download(url, answered)
        if (outcome === 'missing') continue
        asked++
        if (outcome === 'mismatch') mismatch = true
        if (typeof outcome !== 'string') return outcome
        break
      }
      this.status = { phase: 'finding' }
    }
    await store.clear('').catch(() => undefined)
    if (mismatch)
      throw new RetrievalError(
        'bad-piece',
        'Every provider returned bytes that do not match the PieceCID'
      )
    if (asked === 0)
      throw new RetrievalError(
        'no-piece',
        'No storage provider lists this piece'
      )
    throw new RetrievalError(
      'unavailable',
      'Providers list this piece, but none returned it'
    )
  }

  /** An error for a piece that is not downloaded, with a provider's own link when one answers. */
  async #refuse(
    code: 'too-large' | 'no-space',
    message: string,
    request: LoadRequest
  ): Promise<RetrievalError> {
    const error = new RetrievalError(code, message)
    try {
      for await (const source of this.#sources(request))
        for (const url of source.urls) {
          const response = await this.#fetch(url, {
            method: 'HEAD',
            signal: AbortSignal.timeout(HEADERS_TIMEOUT_MS),
          }).catch(() => undefined)
          if (response?.ok !== true) continue
          error.direct = response.url || url
          return error
        }
    } catch {
      // Without a link the error still says why the piece did not open.
    }
    return error
  }

  /** The copy in the store, when its bytes still match the PieceCID. */
  async #fromStore(): Promise<VerifiedPiece | undefined> {
    const { piece } = this
    const { store } = this.#options
    let meta: Meta
    try {
      const saved = await store.get('meta')
      if (saved == null) return undefined
      meta = JSON.parse(new TextDecoder().decode(saved)) as Meta
      if (
        typeof meta.id !== 'string' ||
        typeof meta.provider !== 'string' ||
        meta.chunkBytes !== this.#chunkBytes
      )
        throw new Error('unreadable')
    } catch {
      await store.clear('').catch(() => undefined)
      return undefined
    }
    this.status = { phase: 'checking', received: 0, size: piece.size }
    const ingest = new Ingest(piece, this.#chunkBytes)
    let received = 0
    let intact = true
    try {
      for (let index = 0; received < piece.size; index++) {
        const chunk = await store.get(`chunk/${meta.id}/${index}`)
        const expected = Math.min(this.#chunkBytes, piece.size - received)
        if (chunk?.length !== expected) {
          intact = false
          break
        }
        await ingest.write(chunk)
        received += chunk.length
        this.status = { phase: 'checking', received, size: piece.size }
      }
      intact &&= await ingest.finish()
    } catch {
      intact = false
    }
    if (!intact) {
      ingest.dispose()
      await store.clear('').catch(() => undefined)
      return undefined
    }
    return this.#serve(ingest, meta)
  }

  #serve(ingest: Ingest, meta: Meta): VerifiedPiece {
    const verified: VerifiedPiece = new VerifiedPiece({
      piece: this.piece,
      ingest,
      store: this.#options.store,
      meta,
      damaged: () => {
        // The next request fetches the piece again.
        if (this.#loaded !== verified) return
        this.#loaded = undefined
        this.status = { phase: 'idle' }
        void this.#options.store.clear('').catch(() => undefined)
      },
    })
    return verified
  }

  /**
   * Download from one URL and check the bytes.
   *
   * @param url - The URL, which may redirect to a provider.
   * @param answered - Gets the origin of the provider that answered.
   * @returns The piece or where it opens instead, `missing` for a 404,
   *   `mismatch` for bytes that are not the piece, and `failed` for any other failure.
   */
  async #download(
    url: string,
    answered: Set<string>
  ): Promise<Loaded | 'missing' | 'mismatch' | 'failed'> {
    const { piece } = this
    const { store } = this.#options
    const abort = new AbortController()
    let response: Response
    const headers = setTimeout(() => abort.abort(), HEADERS_TIMEOUT_MS)
    try {
      // The provider marks a piece as immutable. The HTTP cache would then keep a second copy of it.
      response = await this.#fetch(url, {
        signal: abort.signal,
        cache: 'no-store',
      })
    } catch {
      return 'failed'
    } finally {
      clearTimeout(headers)
    }
    if (!response.ok || response.body == null) {
      await response.body?.cancel().catch(() => undefined)
      return response.status === 404 ? 'missing' : 'failed'
    }
    const provider = new URL(response.url || url).origin
    answered.add(provider)
    const id = crypto.randomUUID()
    const prefix = `chunk/${id}/`
    const ingest = new Ingest(piece, this.#chunkBytes, (index, chunk) =>
      store.set(`${prefix}${index}`, chunk)
    )
    const reader = response.body.getReader()
    /** Stop the download and remove what it stored. */
    const drop = async (): Promise<void> => {
      abort.abort()
      ingest.dispose()
      await reader.cancel().catch(() => undefined)
      await store.clear(prefix).catch(() => undefined)
    }
    let received = 0
    let root: CID | undefined
    let listed: Promise<boolean> | undefined
    let redirect = false
    this.status = { phase: 'downloading', received, size: piece.size, provider }
    try {
      for (;;) {
        const { done, value } = await readOrStall(
          reader,
          this.#options.stallMs ?? STALL_MS
        )
        if (done) break
        received += value.length
        if (received > piece.size) {
          await drop()
          return 'mismatch'
        }
        await ingest.write(value)
        this.status = {
          phase: 'downloading',
          received,
          size: piece.size,
          provider,
        }
        const { roots } = ingest.car
        if (
          listed == null &&
          this.#options.listed != null &&
          roots?.length === 1 &&
          !ingest.car.failed
        ) {
          root = roots[0] as CID
          // The router answers while the download goes on. A root with an IPFS origin ends it.
          listed = this.#options
            .listed(
              root,
              AbortSignal.any([
                abort.signal,
                AbortSignal.timeout(REDIRECT_WAIT_MS),
              ])
            )
            .catch(() => false)
          void listed.then((yes) => {
            if (!yes) return
            redirect = true
            abort.abort()
          })
        }
      }
    } catch (error) {
      await drop()
      if (redirect && root != null) return { redirect: root, provider }
      if (full(error)) throw noSpace(response.url || url)
      return 'failed'
    }
    if (listed != null && root != null && (await listed)) {
      await drop()
      return { redirect: root, provider }
    }
    if (received !== piece.size) {
      await drop()
      return 'mismatch'
    }
    let matches: boolean
    try {
      matches = await ingest.finish()
    } catch (error) {
      // The last chunk could not be stored.
      await drop()
      if (full(error)) throw noSpace(response.url || url)
      return 'failed'
    }
    if (!matches) {
      await drop()
      return 'mismatch'
    }
    const meta: Meta = { id, provider, chunkBytes: this.#chunkBytes }
    await store.set('meta', new TextEncoder().encode(JSON.stringify(meta)))
    return this.#serve(ingest, meta)
  }
}
