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
  /** Release underlying native or WASM memory via `using`. */
  [Symbol.dispose](): void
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
 * Callers must call `free()` in a `finally` block (or bind with `using`) once
 * finished.
 */
export function createPieceHasher(): PieceHasher {
  const inner = Commp.create()

  const hasher: PieceHasher = {
    write(chunk) {
      inner.write(chunk)
      return hasher
    },
    async writeAsync(chunk) {
      await inner.writeAsync(chunk)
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
      inner.free()
    },
    [Symbol.dispose]() {
      inner.free()
    },
  }
  return hasher
}

/**
 * Compute the PieceCID v2 of a byte buffer, `ReadableStream`, or
 * `AsyncIterable` using `@hugomrdias/commp-native`'s async `calculate` helper.
 */
export async function calculatePieceCid(
  input: Commp.CommPInput,
  signal?: AbortSignal
): Promise<Piece.PieceCID> {
  return pieceCidFromDigest(await Commp.calculate(input, { signal }))
}

/**
 * Create a pass-through `TransformStream` that computes a PieceCID v2
 * asynchronously via `@hugomrdias/commp-native`'s `transformStream` helper
 * while forwarding chunks downstream.
 */
export function pieceCidTransformStream(): {
  transform: TransformStream<Uint8Array, Uint8Array>
  result: Promise<Piece.PieceCID>
} {
  const { transform, result } = Commp.transformStream()
  const cidResult = result.then(pieceCidFromDigest)
  // Avoid unhandled rejections if a downstream error aborts the stream before
  // the caller awaits `result`; awaiting `result` still rejects with the cause.
  void cidResult.catch(() => undefined)
  return { transform, result: cidResult }
}
