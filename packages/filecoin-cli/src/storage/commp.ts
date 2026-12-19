import * as Piece from '@filoz/synapse-core/piece'
import * as Commp from '@hugomrdias/commp-native'

/**
 * Streaming CommP hasher backed by `@hugomrdias/commp-native` (hardware SHA-2
 * + rayon worker pool on supported platforms, automatic SIMD128 WASM fallback
 * otherwise).
 *
 * Only one async operation (`writeAsync` or `digestAsync`) may be in flight at
 * a time; callers must await each async call before starting the next or
 * calling `free()`.
 *
 * @see https://github.com/hugomrdias/commp
 */
export interface PieceHasher {
  /** Feed bytes synchronously into the hasher. */
  write(chunk: Uint8Array): PieceHasher
  /** Feed bytes asynchronously off the JS event loop. */
  writeAsync(chunk: Uint8Array): Promise<PieceHasher>
  /** Number of unpadded payload bytes written so far. */
  count(): bigint
  /** Finalize synchronously into a PieceCID v2. */
  digest(): Piece.PieceCID
  /** Finalize asynchronously off the JS event loop into a PieceCID v2. */
  digestAsync(): Promise<Piece.PieceCID>
  /** Reset the hasher to reuse it for another piece. */
  reset(): PieceHasher
  /** Release underlying native or WASM memory. Idempotent. */
  free(): void
}

/**
 * Whether the native Rust N-API addon is active (`false` when running on the
 * automatic `@hugomrdias/commp-wasm` fallback).
 */
export const isNativeCommp: boolean = Commp.isNative

/** Description of the active CommP backend (e.g. ISA and thread count). */
export function commpBackend(): string {
  return Commp.backend()
}

/**
 * Convert a `@hugomrdias/commp-native` multihash digest into a validated
 * `@filoz/synapse-core/piece` {@link Piece.PieceCID} (CIDv1, raw codec `0x55`,
 * `fr32-sha256-trunc254-padbintree` multihash).
 *
 * @see https://github.com/filecoin-project/FIPs/blob/master/FRCs/frc-0069.md
 */
export function pieceCidFromDigest(digest: Commp.PieceDigest): Piece.PieceCID {
  const cidBytes = new Uint8Array(2 + digest.bytes.length)
  cidBytes[0] = 0x01
  cidBytes[1] = Piece.CODEC_CODE
  cidBytes.set(digest.bytes, 2)
  return Piece.from(cidBytes)
}

/**
 * Create a streaming {@link PieceHasher} backed by `@hugomrdias/commp-native`.
 * Callers must call `free()` in a `finally` block once finished.
 */
export function createPieceHasher(): PieceHasher {
  const inner = Commp.create()
  let freed = false

  const hasher: PieceHasher = {
    write(chunk) {
      if (chunk.length > 0) inner.write(chunk)
      return hasher
    },
    async writeAsync(chunk) {
      if (chunk.length > 0) await inner.writeAsync(chunk)
      return hasher
    },
    count() {
      return inner.count()
    },
    digest() {
      return pieceCidFromDigest(inner.digest())
    },
    async digestAsync() {
      return pieceCidFromDigest(await inner.digestAsync())
    },
    reset() {
      inner.reset()
      return hasher
    },
    free() {
      if (freed) return
      freed = true
      inner.free()
    },
  }
  return hasher
}

/**
 * Compute the PieceCID v2 of a byte buffer, `ReadableStream`, or
 * `AsyncIterable` using `@hugomrdias/commp-native`'s async worker pool.
 *
 * Overlaps reading the next chunk from an async source with hashing the
 * current chunk natively, and waits for any in-flight native task before
 * freeing the hasher on error or abort.
 */
export async function calculatePieceCid(
  input: Uint8Array | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
  signal?: AbortSignal
): Promise<Piece.PieceCID> {
  signal?.throwIfAborted()
  if (input instanceof Uint8Array) {
    return pieceCidFromDigest(await Commp.digestAsync(input))
  }
  const hasher = createPieceHasher()
  let pending: Promise<unknown> | undefined
  try {
    for await (const chunk of toAsyncIterable(input)) {
      signal?.throwIfAborted()
      if (chunk.length === 0) continue
      await pending
      pending = hasher.writeAsync(chunk)
    }
    await pending
    pending = undefined
    signal?.throwIfAborted()
    return await hasher.digestAsync()
  } finally {
    await pending?.catch(() => undefined)
    hasher.free()
  }
}

/**
 * A pass-through `TransformStream` that computes a PieceCID v2 asynchronously
 * on `@hugomrdias/commp-native`'s worker pool while forwarding chunks
 * downstream.
 *
 * Each chunk starts hashing before being enqueued downstream so network I/O
 * overlaps with native SHA-2, while `transform` awaits the write before
 * returning so callers that reuse buffers cannot race with native reads.
 */
export function pieceCidTransformStream(): {
  transform: TransformStream<Uint8Array, Uint8Array>
  result: Promise<Piece.PieceCID>
} {
  const hasher = createPieceHasher()
  const {
    promise: result,
    resolve,
    reject,
  } = Promise.withResolvers<Piece.PieceCID>()
  // Avoid unhandled rejections if a downstream error aborts the stream before
  // the caller awaits `result`; awaiting `result` still rejects with the cause.
  void result.catch(() => undefined)

  let settled = false
  let pending: Promise<unknown> | undefined

  const resolveOnce = (cid: Piece.PieceCID) => {
    if (settled) return
    settled = true
    resolve(cid)
  }

  const rejectOnce = (error: unknown) => {
    if (settled) return
    settled = true
    reject(error)
  }

  const cleanup = async () => {
    await pending?.catch(() => undefined)
    pending = undefined
    hasher.free()
  }

  /** WHATWG `Transformer` with the runtime-supported `cancel` hook. */
  type CancellableTransformer = Transformer<Uint8Array, Uint8Array> & {
    cancel?: (reason?: unknown) => Promise<void> | void
  }

  const transformer: CancellableTransformer = {
    async transform(chunk, controller) {
      if (chunk.length === 0) {
        controller.enqueue(chunk)
        return
      }
      const write = hasher.writeAsync(chunk)
      pending = write
      try {
        controller.enqueue(chunk)
        await write
      } catch (error) {
        rejectOnce(error)
        await cleanup()
        throw error
      } finally {
        if (pending === write) pending = undefined
      }
    },
    async flush() {
      try {
        const digest = hasher.digestAsync()
        pending = digest
        const cid = await digest
        resolveOnce(cid)
      } catch (error) {
        rejectOnce(error)
        throw error
      } finally {
        await cleanup()
      }
    },
    async cancel(reason) {
      rejectOnce(reason ?? new Error('PieceCID stream was cancelled.'))
      await cleanup()
    },
  }

  const transform = new TransformStream<Uint8Array, Uint8Array>(transformer)

  return { transform, result }
}

/** Yield chunks from a `ReadableStream` or `AsyncIterable` cleanly. */
function toAsyncIterable(
  source: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>
): AsyncIterable<Uint8Array> {
  if ('getReader' in source && typeof source.getReader === 'function') {
    return {
      [Symbol.asyncIterator]() {
        const reader = source.getReader()
        return {
          async next() {
            const { done, value } = await reader.read()
            return done
              ? { done: true, value: undefined }
              : { done: false, value }
          },
          async return() {
            await reader.cancel().catch(() => undefined)
            reader.releaseLock()
            return { done: true, value: undefined }
          },
        }
      },
    }
  }
  return source
}
